//! 仅由本机宿主在用户主动选择时启动。路径只经标准输出管道返回。
use audiolens_engine::{Fault, Result};
use std::{
    fs::OpenOptions,
    io::{self, IsTerminal},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};
use windows::{
    core::{PCWSTR, PWSTR},
    Win32::{Foundation::HANDLE, Storage::FileSystem::*, UI::Controls::Dialogs::*},
};

const DENIED: Fault = Fault::PermissionDenied;

fn redirected_pipe(stream: impl AsRawHandle + IsTerminal) -> bool {
    !stream.is_terminal()
        && unsafe { GetFileType(HANDLE(stream.as_raw_handle())) == FILE_TYPE_PIPE }
}

fn authorize(args: &[String], marker: Option<&str>, input: bool, output: bool) -> Result<()> {
    if !args.is_empty() {
        return Err(Fault::InvalidParam);
    }
    if marker != Some("1") || !input || !output {
        return Err(DENIED);
    }
    Ok(())
}

pub(super) fn choose(args: &[String]) -> Result<()> {
    authorize(
        args,
        std::env::var("AUDIOLENS_PICK_MEDIA").ok().as_deref(),
        redirected_pipe(io::stdin()),
        redirected_pipe(io::stdout()),
    )?;
    let mut buffer = vec![0u16; 32768];
    let filter: Vec<_> = "本地音频或视频音轨\0*.wav;*.mp3;*.m4a;*.mp4;*.aac;*.flac\0\0"
        .encode_utf16()
        .collect();
    // 不允许多选，不解析快捷方式，不加入最近使用列表。缓冲区在同步调用期间有效。
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        lpstrFilter: PCWSTR(filter.as_ptr()),
        nFilterIndex: 1,
        lpstrFile: PWSTR(buffer.as_mut_ptr()),
        nMaxFile: buffer.len() as u32,
        Flags: OFN_EXPLORER
            | OFN_FILEMUSTEXIST
            | OFN_PATHMUSTEXIST
            | OFN_HIDEREADONLY
            | OFN_NOCHANGEDIR
            | OFN_NODEREFERENCELINKS
            | OFN_DONTADDTORECENT
            | OFN_NONETWORKBUTTON,
        ..Default::default()
    };
    if !unsafe { GetOpenFileNameW(&mut dialog) }.as_bool() {
        return Err(DENIED);
    }
    let path = decode_selection(&buffer)?;
    with_local_file(&path, || super::emit(&serde_json::json!({"path":path})))
}

fn decode_selection(buffer: &[u16]) -> Result<String> {
    let end = buffer.iter().position(|&c| c == 0).ok_or(DENIED)?;
    if end == 0 || buffer[end + 1..].iter().any(|&c| c != 0) {
        return Err(DENIED);
    }
    String::from_utf16(&buffer[..end]).map_err(|_| DENIED)
}

fn ordinary_name(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.chars().any(char::is_control)
        || name.contains([':', '/', '?', '*', '"', '<', '>', '|'])
    {
        return false;
    }
    // DOS 设备名带扩展名或在点前加空格仍可指向设备。
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        base.as_str(),
        "CON" | "PRN" | "NUL" | "AUX" | "CONIN$" | "CONOUT$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix)
            .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
    })
}

fn valid_path(path: &str) -> bool {
    // 在任何文件系统访问前只接受盘符绝对路径，禁止 UNC、设备命名空间、ADS 和路径折叠。
    matches!(
        path.as_bytes(),
        [b'A'..=b'Z' | b'a'..=b'z', b':', b'\\', ..]
    ) && path[3..].split('\\').all(ordinary_name)
        && Path::new(path)
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|s| {
                matches!(
                    s.to_ascii_lowercase().as_str(),
                    "wav" | "mp3" | "m4a" | "mp4" | "aac" | "flac"
                )
            })
}

fn local_volume(target: &str) -> bool {
    target
        .strip_prefix(r"\Device\HarddiskVolume")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
}

fn check_drive(letter: u8) -> Result<()> {
    // 先查本机 DOS 映射，网络重定向器和 SUBST 均不得继续探测。
    let drive = [letter as u16, 58, 0];
    let root = [letter as u16, 58, 92, 0];
    let mut targets = [0u16; 1024];
    let count = unsafe { QueryDosDeviceW(PCWSTR(drive.as_ptr()), Some(&mut targets)) } as usize;
    let end = targets[..count]
        .iter()
        .position(|&c| c == 0)
        .ok_or(DENIED)?;
    if !local_volume(&String::from_utf16(&targets[..end]).map_err(|_| DENIED)?)
        || !matches!(unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) }, 2 | 3)
    {
        return Err(DENIED);
    }
    Ok(())
}

fn ordinary_entry(attributes: u32, links: u32, leaf: bool) -> bool {
    let blocked = FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_OFFLINE;
    attributes & blocked.0 == 0
        && (attributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0) != leaf
        && (!leaf || links == 1)
}

fn with_local_file(path: &str, send: impl FnOnce() -> Result<()>) -> Result<()> {
    if !valid_path(path) {
        return Err(DENIED);
    }
    check_drive(path.as_bytes()[0])?;
    // 从根向下打开各级目录本身，不跟随重解析点。回传结束前不共享删除权限。
    let mut guards = Vec::new();
    let mut current = Path::new(&path[..3]).to_owned();
    let mut names = path[3..].split('\\').peekable();
    while let Some(name) = names.next() {
        current.push(name);
        let leaf = names.peek().is_none();
        let mut opts = OpenOptions::new();
        opts.custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0);
        if leaf {
            opts.read(true).share_mode(FILE_SHARE_READ.0);
        } else {
            opts.access_mode(FILE_READ_ATTRIBUTES.0)
                .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0);
        }
        let file = opts.open(&current).map_err(|_| DENIED)?;
        let handle = HANDLE(file.as_raw_handle());
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe {
            if GetFileType(handle) != FILE_TYPE_DISK {
                return Err(DENIED);
            }
            GetFileInformationByHandle(handle, &mut info).map_err(|_| DENIED)?;
        }
        if !ordinary_entry(info.dwFileAttributes, info.nNumberOfLinks, leaf) {
            return Err(DENIED);
        }
        guards.push(file);
    }
    send()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_both_pipes_exact_marker_and_no_arguments() {
        assert_eq!(authorize(&[], Some("1"), true, true), Ok(()));
        for marker in [None, Some("0"), Some("1 ")] {
            assert_eq!(authorize(&[], marker, true, true), Err(DENIED));
        }
        for (input, output) in [(false, true), (true, false), (false, false)] {
            assert_eq!(authorize(&[], Some("1"), input, output), Err(DENIED));
        }
        assert_eq!(
            authorize(&["--help".into()], Some("1"), true, true),
            Err(Fault::InvalidParam)
        );
    }

    #[test]
    fn single_utf16_name_only() {
        for ext in ["WAV", "Mp3", "m4a", "mp4", "aac", "flac"] {
            let name = format!(r"D:\音乐\样片 𝄞.{ext}");
            let units: Vec<_> = name.encode_utf16().chain([0, 0]).collect();
            assert!(decode_selection(&units).is_ok_and(|path| path == name && valid_path(&path)));
        }
        for bad in [&[0][..], &[1], &[0xd800, 0], &[1, 0, 2, 0]] {
            assert!(decode_selection(bad).is_err());
        }
    }

    #[test]
    fn rejects_nonlocal_and_ambiguous_paths_without_io() {
        for path in [
            r"\\server\share\a.wav",
            r"\\?\C:\a.wav",
            r"\\.\C:\a.wav",
            r"C:a.wav",
            "https://example.invalid/a.mp3",
            "file:///C:/a.wav",
            r"C:\a:stream.mp3",
            r"C:\..\a.mp4",
            r"D:\.\a.wav",
            r"D:\a.wav\",
            r"C:\nul.wav",
            r"C:\com¹.mp3",
            r"C:\LPT1 .wav",
            r"C:\audio.wav.lnk",
            r"C:\a.m3u",
            r"C:\dir.\a.wav",
            "C:\\a\0.wav",
        ] {
            assert!(!valid_path(path));
        }
        for mapping in [
            r"\Device\Mup\share",
            r"\Device\LanmanRedirector\share",
            r"\??\C:\dir",
        ] {
            assert!(!local_volume(mapping));
        }
        assert!(!ordinary_entry(FILE_ATTRIBUTE_DIRECTORY.0, 1, true));
        assert!(!ordinary_entry(FILE_ATTRIBUTE_REPARSE_POINT.0, 1, true));
        assert!(!ordinary_entry(
            (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT).0,
            1,
            false
        ));
        assert!(!ordinary_entry(FILE_ATTRIBUTE_NORMAL.0, 2, true));
    }

    #[test]
    fn reads_existing_project_samples_only() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(2)
            .unwrap();
        for sample in [
            r"public\samples\audiolens-promo.mp4",
            r"tests\fixtures\input\voice.wav",
        ] {
            let path = repo.join(sample);
            assert_eq!(with_local_file(path.to_str().unwrap(), || Ok(())), Ok(()));
        }
        let absent = repo.join(r"public\samples\missing-picker-test.wav");
        assert_eq!(
            with_local_file(absent.to_str().unwrap(), || Ok(())),
            Err(DENIED)
        );
    }
}
