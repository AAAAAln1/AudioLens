use crate::{Fault, Result};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::windows::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::{Component, Path, PathBuf, Prefix};
use windows::{
    core::PCWSTR,
    Win32::{Foundation::HANDLE, Storage::FileSystem::*},
};

pub(super) struct Local {
    pub(super) name: Vec<u16>,
    _guards: Vec<File>,
}

fn checked_path(path: &Path) -> Result<PathBuf> {
    let bad = Fault::InvalidParam;
    let raw = path.to_str().ok_or(bad)?;
    let disk = matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)));
    if disk && !path.is_absolute() || !disk && path.has_root() {
        return Err(bad);
    }
    let tail = if disk { &raw[2..] } else { raw };
    if tail.contains([':', '\0', '?', '*', '"', '<', '>', '|']) || tail.ends_with(['/', '\\']) {
        return Err(bad);
    }
    let mut full = if disk {
        PathBuf::new()
    } else {
        std::env::current_dir().map_err(|_| bad)?
    };
    for part in path.components() {
        match part {
            Component::ParentDir => {
                if !full.pop() {
                    return Err(bad);
                }
            }
            Component::CurDir => (),
            Component::Normal(name) => {
                let s = name.to_str().ok_or(bad)?;
                let stem = s
                    .split('.')
                    .next()
                    .unwrap_or_default()
                    .trim_end()
                    .to_ascii_uppercase();
                if s.ends_with([' ', '.'])
                    || matches!(
                        stem.as_str(),
                        "NUL" | "AUX" | "PRN" | "CON" | "CONIN$" | "CONOUT$"
                    )
                    || ["COM", "LPT"].iter().any(|p| {
                        stem.strip_prefix(p)
                            .is_some_and(|v| v.chars().count() == 1 && "0123456789¹²³".contains(v))
                    })
                {
                    return Err(bad);
                }
                full.push(name);
            }
            _ => full.push(part),
        }
    }
    if !matches!(full.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    {
        return Err(bad);
    }
    Ok(full)
}

impl Local {
    pub(super) fn open(path: &Path) -> Result<Self> {
        let full = checked_path(path)?;
        let ext = full
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "mp4" | "m4a" | "wav" | "mp3" | "aac" | "flac") {
            return Err(Fault::Unsupported);
        }
        let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
        let mut parts = full.ancestors().collect::<Vec<_>>();
        let root = parts.pop().ok_or(Fault::InvalidParam)?;
        // 先筛掉网络映射盘，再逐级打开重解析点本身，不跟随链接或云占位符。
        let root_name = wide(root);
        let letter = [root_name[0], b':' as u16, 0];
        let mut target = [0u16; 1024];
        let n = unsafe { QueryDosDeviceW(PCWSTR(letter.as_ptr()), Some(&mut target)) };
        let volume = String::from_utf16_lossy(&target[..n as usize]);
        let suffix = volume
            .split('\0')
            .next()
            .unwrap_or_default()
            .strip_prefix(r"\Device\HarddiskVolume");
        if !suffix.is_some_and(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())) {
            return Err(Fault::PermissionDenied);
        }
        let drive = unsafe { GetDriveTypeW(PCWSTR(root_name.as_ptr())) };
        if !matches!(drive, 2 | 3) {
            return Err(Fault::PermissionDenied);
        }
        let mut guards = Vec::new();
        for part in parts.into_iter().rev() {
            let leaf = part == full;
            let mut opts = OpenOptions::new();
            opts.custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0);
            if leaf {
                opts.read(true).share_mode(FILE_SHARE_READ.0);
            } else {
                opts.access_mode(FILE_READ_ATTRIBUTES.0)
                    .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0);
            }
            let file = opts.open(part).map_err(|e| match e.raw_os_error() {
                Some(5) => Fault::PermissionDenied,
                Some(32) => Fault::DeviceBusy,
                _ => Fault::InvalidParam,
            })?;
            let meta = file.metadata().map_err(|_| Fault::PermissionDenied)?;
            let flags =
                FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_DEVICE;
            if meta.file_attributes() & flags.0 != 0
                || meta.is_dir() == leaf
                || unsafe { GetFileType(HANDLE(file.as_raw_handle())) } != FILE_TYPE_DISK
            {
                return Err(Fault::PermissionDenied);
            }
            guards.push(file);
        }
        // 扩展名和容器头必须同时匹配，禁止把改名的播放列表交给解析器。
        let mut h = [0; 12];
        guards
            .last_mut()
            .ok_or(Fault::InvalidParam)?
            .read_exact(&mut h)
            .map_err(|_| Fault::IncompleteSession)?;
        let valid = match ext.as_str() {
            "wav" => &h[..4] == b"RIFF" && &h[8..] == b"WAVE",
            "mp3" => h.starts_with(b"ID3") || (h[0] == 0xff && h[1] & 0xe6 == 0xe2),
            "aac" => h[0] == 0xff && h[1] & 0xf6 == 0xf0,
            "flac" => h.starts_with(b"fLaC"),
            _ => &h[4..8] == b"ftyp",
        };
        if !valid {
            return Err(Fault::Unsupported);
        }
        if ext == "wav" {
            let declared = u32::from_le_bytes(h[4..8].try_into().unwrap()) as u64 + 8;
            let actual = guards
                .last()
                .ok_or(Fault::InvalidParam)?
                .metadata()
                .map_err(|_| Fault::IncompleteSession)?
                .len();
            if declared > actual {
                return Err(Fault::IncompleteSession);
            }
        }
        Ok(Self {
            name: wide(&full),
            _guards: guards,
        })
    }
}
