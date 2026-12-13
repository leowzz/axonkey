use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ShellRevealAction {
    OpenDirectory(PathBuf),
    RevealFile(PathBuf),
}

fn normalize_shell_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{stripped}"));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn resolve_backup_action(path: &str, directory: bool) -> Result<ShellRevealAction, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("备份文件路径为空".into());
    }
    let resolved = normalize_shell_path(
        std::path::absolute(Path::new(trimmed))
            .map_err(|error| format!("无法定位备份文件：{error}"))?,
    );
    if directory {
        if resolved.is_dir() {
            return Ok(ShellRevealAction::OpenDirectory(resolved));
        }
        if resolved.is_file() {
            let parent = resolved
                .parent()
                .filter(|dir| dir.is_dir())
                .ok_or_else(|| "无法定位备份文件所在目录".to_string())?;
            return Ok(ShellRevealAction::OpenDirectory(parent.to_path_buf()));
        }
        return Err("备份文件或目录不存在，可能已被移动或删除".into());
    }
    if resolved.is_file() {
        return Ok(ShellRevealAction::RevealFile(resolved));
    }
    if resolved.is_dir() {
        return Ok(ShellRevealAction::OpenDirectory(resolved));
    }
    Err("备份文件不存在，可能已被移动或删除".into())
}

fn resolve_shell_target(
    target: &Path,
    _reveal_file: bool,
    label: &str,
) -> Result<ShellRevealAction, String> {
    let resolved = normalize_shell_path(
        std::path::absolute(target).map_err(|error| format!("无法定位{label}：{error}"))?,
    );
    if resolved.is_dir() {
        return Ok(ShellRevealAction::OpenDirectory(resolved));
    }
    if resolved.is_file() {
        // Never execute arbitrary files via shell "open"; always reveal in file manager.
        return Ok(ShellRevealAction::RevealFile(resolved));
    }
    Err(format!("无法定位{label}，目标可能已被移动或删除"))
}

#[cfg(any(target_os = "windows", test))]
fn format_explorer_select_arg(file: &Path) -> Result<String, String> {
    let text = file.to_string_lossy();
    if text.is_empty() || text.contains('"') || text.chars().any(char::is_control) {
        return Err("文件路径包含非法控制字符或引号".into());
    }
    Ok(format!("/select,\"{text}\""))
}

fn execute_shell_reveal(action: &ShellRevealAction, label: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/open");
        match action {
            ShellRevealAction::OpenDirectory(dir) => {
                if !dir.is_dir() {
                    return Err(format!("无法打开{label}：目录不存在"));
                }
                command.arg("--").arg(dir);
            }
            ShellRevealAction::RevealFile(file) => {
                if !file.is_file() {
                    return Err(format!("无法定位{label}：文件不存在"));
                }
                // Reveal the file in Finder, including paths inside .app folders.
                command.arg("-R").arg("--").arg(file);
            }
        }
        let output = command
            .output()
            .map_err(|error| format!("无法打开{label}：{error}"))?;
        if !output.status.success() {
            return Err(format!(
                "无法打开{label}：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        match action {
            ShellRevealAction::OpenDirectory(dir) => {
                if !dir.is_dir() {
                    return Err(format!("无法打开{label}：目录不存在"));
                }
                std::process::Command::new("explorer.exe")
                    .arg(dir)
                    .spawn()
                    .map_err(|error| format!("无法打开{label}：{error}"))?;
                Ok(())
            }
            ShellRevealAction::RevealFile(file) => {
                if !file.is_file() {
                    return Err(format!("无法定位{label}：文件不存在"));
                }
                let select_arg = format_explorer_select_arg(file)?;
                std::process::Command::new("explorer.exe")
                    .raw_arg(select_arg)
                    .spawn()
                    .map_err(|error| format!("无法定位{label}：{error}"))?;
                Ok(())
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = action;
        Err(format!("当前系统暂不支持打开{label}"))
    }
}

pub(crate) fn open_shell_target(
    _app: &tauri::AppHandle,
    target: &Path,
    reveal_file: bool,
    label: &str,
) -> Result<(), String> {
    let action = resolve_shell_target(target, reveal_file, label)?;
    execute_shell_reveal(&action, label)
}

#[tauri::command]
pub async fn open_backup_location(
    _app: tauri::AppHandle,
    path: String,
    directory: bool,
) -> Result<(), String> {
    let action = resolve_backup_action(&path, directory)?;
    execute_shell_reveal(&action, "备份")
}

#[cfg(test)]
mod tests {
    use super::{
        format_explorer_select_arg, resolve_backup_action, resolve_shell_target, ShellRevealAction,
    };
    use std::path::Path;

    #[test]
    fn resolves_exported_files_without_changing_unicode_or_shell_characters() {
        let folder = std::env::temp_dir().join(format!(
            "axonkey-backup-open-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("备份 100% & data.json");
        std::fs::write(&file, "{}").unwrap();

        // directory=false reveals the file in file manager instead of executing it.
        assert_eq!(
            resolve_backup_action(file.to_str().unwrap(), false).unwrap(),
            ShellRevealAction::RevealFile(file.clone())
        );
        // directory=true on a file opens its parent directory.
        assert_eq!(
            resolve_backup_action(file.to_str().unwrap(), true).unwrap(),
            ShellRevealAction::OpenDirectory(folder.clone())
        );
        // directory=true on a directory opens that directory directly.
        assert_eq!(
            resolve_backup_action(folder.to_str().unwrap(), true).unwrap(),
            ShellRevealAction::OpenDirectory(folder.clone())
        );
        // open_shell_target never executes files even when reveal_file=false.
        assert_eq!(
            resolve_shell_target(&file, false, "测试").unwrap(),
            ShellRevealAction::RevealFile(file.clone())
        );
        assert_eq!(
            resolve_shell_target(&folder, false, "测试").unwrap(),
            ShellRevealAction::OpenDirectory(folder.clone())
        );

        std::fs::remove_file(&file).unwrap();
        assert!(resolve_backup_action(file.to_str().unwrap(), false).is_err());
        assert!(resolve_backup_action(file.to_str().unwrap(), true).is_err());
        std::fs::remove_dir(folder).unwrap();
    }

    #[test]
    fn rejects_empty_export_paths() {
        assert!(resolve_backup_action("", false).is_err());
        assert!(resolve_backup_action("  ", true).is_err());
    }

    #[test]
    fn formats_explorer_select_argument_and_rejects_control_or_quote_characters() {
        assert_eq!(
            format_explorer_select_arg(Path::new(r"C:\Users\demo\备份 & test.json")).unwrap(),
            r#"/select,"C:\Users\demo\备份 & test.json""#
        );
        assert!(format_explorer_select_arg(Path::new("bad\"quote.json")).is_err());
        assert!(format_explorer_select_arg(Path::new("bad\nline.json")).is_err());
        assert!(format_explorer_select_arg(Path::new("")).is_err());
    }
}
