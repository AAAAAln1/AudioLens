use super::{Fault, Result, Snapshot};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use windows::Win32::{
    Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT},
    System::Com::CoTaskMemFree,
    UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT},
};

pub(super) struct Journal {
    dir: PathBuf,
    snapshot: PathBuf,
    request: PathBuf,
}

fn directory(path: &Path) -> Result<()> {
    if let Err(e) = fs::create_dir(path) {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(Fault::PermissionDenied);
        }
    }
    let meta = fs::symlink_metadata(path).map_err(|_| Fault::PermissionDenied)?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(Fault::PermissionDenied);
    }
    Ok(())
}

impl Journal {
    pub(super) fn open(session: &str) -> Result<Self> {
        let local = unsafe {
            let raw = SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT, None)?;
            let path = raw.to_string();
            CoTaskMemFree(Some(raw.0.cast()));
            path.map_err(|_| Fault::PermissionDenied)?
        };
        if local.starts_with(r"\\") {
            return Err(Fault::PermissionDenied);
        }
        let root = PathBuf::from(local).join("AudioLens");
        directory(&root)?;
        let dir = root.join("GlobalPlayback");
        directory(&dir)?;
        Ok(Self::at(dir, session))
    }

    pub(super) fn at(dir: PathBuf, session: &str) -> Self {
        Self {
            snapshot: dir.join("pending.json"),
            request: dir.join(format!("{session}.restore")),
            dir,
        }
    }

    pub(super) fn lock(&self) -> Result<File> {
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(self.dir.join("guard.lock"))
            .map_err(|e| {
                if e.raw_os_error() == Some(32) {
                    Fault::DeviceBusy
                } else {
                    Fault::PermissionDenied
                }
            })
    }

    pub(super) fn save(&self, snapshot: &Snapshot) -> Result<()> {
        if self.requested()? {
            return Err(Fault::RevisionConflict);
        }
        let bytes = serde_json::to_vec(snapshot).map_err(|_| Fault::Internal)?;
        let mut file = File::create_new(&self.snapshot).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => Fault::IncompleteSession,
            _ => Fault::PermissionDenied,
        })?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| Fault::WriteStall)?;
        drop(file);
        if self.load(&snapshot.session)? != *snapshot {
            return Err(Fault::WriteStall);
        }
        Ok(())
    }

    // 仅更新已经存在的接管记录（输出设备切换时改记新的原设备），不改变写入权限。
    pub(super) fn update(&self, snapshot: &Snapshot) -> Result<()> {
        if !self
            .snapshot
            .try_exists()
            .map_err(|_| Fault::PermissionDenied)?
        {
            return Err(Fault::IncompleteSession);
        }
        let bytes = serde_json::to_vec(snapshot).map_err(|_| Fault::Internal)?;
        let temp = self.dir.join("pending.json.tmp");
        let mut file = File::create(&temp).map_err(|_| Fault::WriteStall)?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| Fault::WriteStall)?;
        drop(file);
        fs::rename(&temp, &self.snapshot).map_err(|_| Fault::WriteStall)?;
        self.load(&snapshot.session)?;
        Ok(())
    }

    pub(super) fn load(&self, session: &str) -> Result<Snapshot> {
        let snapshot = self.read_pending()?;
        snapshot.validate(session)?;
        Ok(snapshot)
    }

    // 仅在已持有全局锁时调用。当前默认设备已不再是虚拟入口（例如用户改回耳机，
    // 或原耳机拔掉后改用扬声器），即可清理旧记录，绝不代写设备。
    pub(super) fn acknowledge_manual_restore(&self, defaults: &[String; 3]) -> Result<()> {
        if !self
            .snapshot
            .try_exists()
            .map_err(|_| Fault::PermissionDenied)?
        {
            return Ok(());
        }
        let pending = self.read_pending()?;
        pending.validate(&pending.session)?;
        if pending.session.len() != 32
            || !pending.session.bytes().all(|b| b.is_ascii_hexdigit())
            || defaults.iter().any(|id| id == &pending.target)
        {
            return Err(Fault::IncompleteSession);
        }
        Self::at(self.dir.clone(), &pending.session).clear()
    }

    fn read_pending(&self) -> Result<Snapshot> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(&self.snapshot)
            .map_err(|_| Fault::IncompleteSession)?;
        if file.metadata().map_err(|_| Fault::IncompleteSession)?.len() > 2048 {
            return Err(Fault::InvalidParam);
        }
        serde_json::from_reader(file.take(2049)).map_err(|_| Fault::InvalidParam)
    }

    pub(super) fn requested(&self) -> Result<bool> {
        self.request
            .try_exists()
            .map_err(|_| Fault::PermissionDenied)
    }

    pub(super) fn clear(&self) -> Result<()> {
        if self.requested()? {
            fs::remove_file(&self.request).map_err(|_| Fault::WriteStall)?;
        }
        fs::remove_file(&self.snapshot).map_err(|_| Fault::WriteStall)
    }

    pub(super) fn request_restore(
        &self,
        session: &str,
        verify: impl FnOnce(&Snapshot) -> Result<()>,
    ) -> Result<()> {
        let snapshot = self.load(session)?;
        // 有监护时由持有通知序列的进程归还。进程已消失则只核验原值。
        match self.lock() {
            Ok(_lock) => {
                if self.load(session)? != snapshot {
                    return Err(Fault::RevisionConflict);
                }
                verify(&snapshot)?;
                self.clear()
            }
            Err(Fault::DeviceBusy) => {
                if !self.requested()? {
                    File::create_new(&self.request).map_err(|_| Fault::WriteStall)?;
                }
                for _ in 0..100 {
                    std::thread::sleep(Duration::from_millis(50));
                    if !self
                        .snapshot
                        .try_exists()
                        .map_err(|_| Fault::PermissionDenied)?
                    {
                        return Ok(());
                    }
                    if let Ok(_lock) = self.lock() {
                        return match self.snapshot.try_exists() {
                            Ok(false) => Ok(()),
                            Ok(true) => Err(Fault::IncompleteSession),
                            Err(_) => Err(Fault::PermissionDenied),
                        };
                    }
                }
                Err(Fault::Timeout)
            }
            Err(e) => Err(e),
        }
    }
}
