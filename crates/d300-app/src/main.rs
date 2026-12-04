// Tecan D300 Craft — desktop shell.
//
// The interface (web-dist/app) runs the design operations; everything that touches files goes
// through these Rust commands, which use the d300-core engine:
//   * open_tdd  — native Open dialog, reads the file and checks it parses as a D300e protocol;
//   * save_tdd  — CROSS-CHECK before writing: the Rust engine re-parses the text produced by the
//                 interface and must re-write it byte-identically, otherwise nothing is written.
//                 Both engines are tested to be identical, so a failure here means a regression
//                 and must never reach the dispenser;
//   * save_sidecar — the experiment file "<name>.craft.json" next to the .tdd (cell lines, PBS border, roles,
//                 readouts); open_tdd returns it when it exists. The .tdd itself never carries this data;
//   * save_package / render_package / reveal_path — SynergyFinder data package (CSV + R code, src/synergy_export.js)
//                 written to a folder (+ .zip), figures rendered by running its analysis.R in the conda env
//                 "synergyfinder" (tools/synergyfinder/environment.yml);
//   * save_text — CSV export;
//   * save_xlsx — Excel export of a readout analysis (workbook model from src/analysis.js, see xlsx.rs).
// Files are written atomically (temporary file + rename) so a failed save never truncates a protocol.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod xlsx;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FilePath};

#[derive(Serialize)]
struct Opened {
    path: String,
    name: String,
    text: String,
    /// Contents of the experiment file next to the protocol, if there is one.
    sidecar: Option<String>,
}

/// "<dir>/<stem>.craft.json" for "<dir>/<stem>.tdd".
fn sidecar_path(tdd: &Path) -> PathBuf {
    let stem = tdd.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    tdd.with_file_name(format!("{stem}.craft.json"))
}

fn to_path(fp: FilePath) -> Result<PathBuf, String> {
    fp.into_path().map_err(|e| format!("Unsupported file location: {e}"))
}

fn file_name(p: &Path) -> String {
    p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("Invalid destination folder")?;
    let tmp = dir.join(format!(".{}.d300tmp", file_name(path)));
    std::fs::write(&tmp, bytes).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not replace {}: {e}", path.display())
    })
}

/// The Rust engine must reproduce the interface's output exactly before anything is written.
fn cross_check(text: &str) -> Result<(), String> {
    let protocol = d300_core::tdd::parse_tdd(text).map_err(|e| format!("Protocol check failed (parse): {e}"))?;
    let again = d300_core::tdd::write_tdd(&protocol).map_err(|e| format!("Protocol check failed (write): {e}"))?;
    if again != text {
        let at = again.bytes().zip(text.bytes()).position(|(a, b)| a != b).unwrap_or(again.len().min(text.len()));
        return Err(format!(
            "Protocol check failed: the Rust engine writes this protocol differently (first difference at byte {at}). \
             Nothing was saved. Please report this file."
        ));
    }
    Ok(())
}

#[tauri::command]
async fn open_tdd(app: AppHandle) -> Result<Option<Opened>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter("D300e protocol", &["tdd"])
        .blocking_pick_file();
    let Some(fp) = picked else { return Ok(None) };
    let path = to_path(fp)?;
    let bytes = std::fs::read(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let text = String::from_utf8(bytes).map_err(|_| format!("{} is not a UTF-8 text file", file_name(&path)))?;
    d300_core::tdd::parse_tdd(&text).map_err(|e| format!("{} is not a valid D300e protocol: {e}", file_name(&path)))?;
    // A missing or unreadable experiment file is not an error: the protocol opens without annotations.
    let sidecar = std::fs::read_to_string(sidecar_path(&path)).ok();
    Ok(Some(Opened { name: file_name(&path), path: path.to_string_lossy().into_owned(), text, sidecar }))
}

#[tauri::command]
async fn save_tdd(app: AppHandle, path: Option<String>, suggested: String, text: String) -> Result<Option<Opened>, String> {
    cross_check(&text)?;
    let path = match path {
        Some(p) => PathBuf::from(p),
        None => {
            let picked = app
                .dialog()
                .file()
                .add_filter("D300e protocol", &["tdd"])
                .set_file_name(&suggested)
                .blocking_save_file();
            let Some(fp) = picked else { return Ok(None) };
            let mut p = to_path(fp)?;
            // append, never replace: set_extension() would turn "exp 1.5 uM" into "exp 1.tdd"
            if p.extension().map(|e| !e.eq_ignore_ascii_case("tdd")).unwrap_or(true) {
                let mut s = p.into_os_string();
                s.push(".tdd");
                p = PathBuf::from(s);
                // the dialog asked about the name as typed, not about this one: never replace a file unasked
                if p.exists() {
                    return Err(format!("{} already exists. Pick that file in the Save dialog to replace it.", p.display()));
                }
            }
            p
        }
    };
    write_atomic(&path, text.as_bytes())?;
    Ok(Some(Opened { name: file_name(&path), path: path.to_string_lossy().into_owned(), text: String::new(), sidecar: None }))
}

/// Write the experiment file next to a protocol that was just saved. The text must be a JSON object.
fn write_sidecar(tdd_path: &Path, text: &str) -> Result<PathBuf, String> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("Experiment file is not valid JSON: {e}"))?;
    if !v.is_object() {
        return Err("Experiment file must be a JSON object".into());
    }
    let p = sidecar_path(tdd_path);
    // Keep the previous version as "<stem>.craft.backup.json": the experiment file holds pasted readouts that
    // exist nowhere else, and a file this version could not read must not be lost by the next save.
    if p.exists() {
        let stem = tdd_path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let backup = tdd_path.with_file_name(format!("{stem}.craft.backup.json"));
        std::fs::copy(&p, &backup).map_err(|e| format!("Could not back up {}: {e}", p.display()))?;
    }
    write_atomic(&p, text.as_bytes())?;
    Ok(p)
}

#[tauri::command]
async fn save_sidecar(tdd_path: String, text: String) -> Result<String, String> {
    write_sidecar(Path::new(&tdd_path), &text).map(|p| p.to_string_lossy().into_owned())
}

#[derive(Deserialize)]
struct PackageFile {
    path: String,
    text: String,
}

/// A package-relative path ("data/x.csv"): no absolute paths, no "..", no empty parts.
fn safe_relative(p: &str) -> Result<PathBuf, String> {
    let path = Path::new(p);
    let ok = !p.is_empty()
        && !path.is_absolute()
        && path.components().all(|c| matches!(c, std::path::Component::Normal(_)));
    if ok {
        Ok(path.to_path_buf())
    } else {
        Err(format!("Refusing to write outside the package folder: {p}"))
    }
}

/// `<parent>/<name>`, or `<name> (2)`, `(3)`… if that exists already (never overwrite an earlier package).
fn unique_dir(parent: &Path, name: &str) -> PathBuf {
    let mut d = parent.join(name);
    let mut n = 2;
    while d.exists() {
        d = parent.join(format!("{name} ({n})"));
        n += 1;
    }
    d
}

fn write_package(dir: &Path, files: &[PackageFile]) -> Result<(), String> {
    for f in files {
        let rel = safe_relative(&f.path)?;
        let full = dir.join(rel);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        }
        write_atomic(&full, f.text.as_bytes())?;
    }
    Ok(())
}

#[derive(Serialize)]
struct SavedPackage {
    dir: String,
    zip: Option<String>,
    /// Why no zip was written, when one was expected.
    zip_error: Option<String>,
}

/// A file time as a zip (DOS) timestamp, in UTC. None before 1980 or after 2107, which the format cannot hold.
/// Known limit: extractors read DOS times as local time, so the files show shifted by the UTC offset
/// (std has no local-time conversion and the app carries no time-zone dependency).
fn zip_time(t: std::time::SystemTime) -> Option<zip::DateTime> {
    let secs = t.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // civil date from days since 1970-01-01 (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    zip::DateTime::from_date_and_time(
        u16::try_from(year).ok()?,
        month as u8,
        day as u8,
        (rem / 3600) as u8,
        (rem % 3600 / 60) as u8,
        (rem % 60) as u8,
    )
    .ok()
}

/// Zip a folder into `zip_path`, with the folder itself as the top-level entry (what `ditto --keepParent` did).
/// Entries are sorted, so the archive does not depend on the directory order of the file system.
fn zip_dir(dir: &Path, zip_path: &Path) -> Result<(), String> {
    use std::io::Write;
    let top = dir.file_name().ok_or("the package folder has no name")?.to_string_lossy().into_owned();
    let file = std::fs::File::create(zip_path).map_err(|e| format!("Could not create {}: {e}", zip_path.display()))?;
    let mut zw = zip::ZipWriter::new(file);
    let base_opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(&d)
            .map_err(|e| format!("Could not read {}: {e}", d.display()))?
            // an entry that cannot be read fails the archive: a zip with files silently missing is worse than none
            .map(|e| e.map(|e| e.path()).map_err(|e| format!("Could not read {}: {e}", d.display())))
            .collect::<Result<_, _>>()?;
        entries.sort();
        for p in entries {
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            let rel = p.strip_prefix(dir).map_err(|e| e.to_string())?;
            let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
            // keep each file's modification time (UTC); without it every entry is dated 1 January 1980
            let opts = match std::fs::metadata(&p).and_then(|m| m.modified()).ok().and_then(zip_time) {
                Some(t) => base_opts.last_modified_time(t),
                None => base_opts,
            };
            zw.start_file(format!("{top}/{}", parts.join("/")), opts).map_err(|e| e.to_string())?;
            let bytes = std::fs::read(&p).map_err(|e| format!("Could not read {}: {e}", p.display()))?;
            zw.write_all(&bytes).map_err(|e| e.to_string())?;
        }
    }
    zw.finish().map_err(|e| e.to_string())?;
    Ok(())
}

/// Ask for a parent folder, write the package into a new subfolder and zip it next to it.
#[tauri::command]
async fn save_package(app: AppHandle, suggested: String, files: Vec<PackageFile>) -> Result<Option<SavedPackage>, String> {
    let picked = app.dialog().file().set_title("Choose where to save the SynergyFinder package").blocking_pick_folder();
    let Some(fp) = picked else { return Ok(None) };
    let parent = to_path(fp)?;
    let name: String = suggested.chars().map(|c| if c == '/' || c == ':' { '_' } else { c }).collect();
    let dir = unique_dir(&parent, &name);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    write_package(&dir, &files)?;
    // append ".zip" (was: with_extension, which cut a folder name at its last dot: "2026.08.28 x" -> "2026.08.zip")
    let zip = {
        let mut s = dir.clone().into_os_string();
        s.push(".zip");
        PathBuf::from(s)
    };
    // (was: macOS `ditto`, so Windows and Linux got no zip)
    let zip_error = if zip.exists() {
        Some(format!("{} already exists", zip.display()))
    } else {
        match zip_dir(&dir, &zip) {
            Ok(()) => None,
            Err(e) => {
                std::fs::remove_file(&zip).ok(); // no half-written archive
                Some(e)
            }
        }
    };
    Ok(Some(SavedPackage {
        dir: dir.to_string_lossy().into_owned(),
        zip: zip_error.is_none().then(|| zip.to_string_lossy().into_owned()),
        zip_error,
    }))
}

/// conda executable: $CONDA_EXE, then the usual per-user and Homebrew install locations (an app started
/// from the Finder does not get the shell's PATH).
fn find_conda() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("CONDA_EXE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    // (was: $HOME and bin/conda only, which finds nothing on Windows)
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let mut cands: Vec<PathBuf> = vec![];
    let names = ["miniforge3", "mambaforge", "miniconda3", "anaconda3"];
    if cfg!(windows) {
        // every root, not the first one set: HOME is often a network drive or set by Git tools
        let mut roots: Vec<PathBuf> = vec![];
        for v in ["USERPROFILE", "HOME", "LOCALAPPDATA", "ProgramData"] {
            if let Some(p) = std::env::var_os(v) {
                roots.push(PathBuf::from(p));
            }
        }
        for r in &roots {
            for d in names {
                cands.push(r.join(d).join("Scripts").join("conda.exe"));
            }
        }
    } else {
        if let Some(h) = &home {
            for d in ["miniforge3", "mambaforge", "miniconda3", "anaconda3", "opt/miniforge3", "opt/anaconda3"] {
                cands.push(h.join(d).join("bin/conda"));
            }
        }
        // system install locations to probe, not project paths (an app started from the Finder or a menu has
        // neither CONDA_EXE nor the shell's PATH)
        for p in ["/opt/homebrew/bin/conda", "/usr/local/bin/conda", "/opt/homebrew/Caskroom/miniforge/base/bin/conda", "/opt/conda/bin/conda"] {
            cands.push(PathBuf::from(p));
        }
    }
    // then the PATH, for installs elsewhere (a distribution's /usr/bin/conda, D:\miniforge3 on the PATH, …)
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for name in if cfg!(windows) { &["conda.exe"][..] } else { &["conda"][..] } {
                cands.push(dir.join(name));
            }
            // "conda init" on Windows puts <root>\condabin (conda.bat) on the PATH; the exe is in <root>\Scripts
            if cfg!(windows) && dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case("condabin")) {
                if let Some(root) = dir.parent() {
                    cands.push(root.join("Scripts").join("conda.exe"));
                }
            }
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

#[derive(Serialize)]
struct RenderResult {
    ok: bool,
    exit_code: Option<i32>,
    figures_ok: usize,
    figures_skipped: usize,
    figures_failed: usize,
    log_tail: String,
}

/// Run the package's analysis.R in the "synergyfinder" conda env (minutes for a large screen).
#[tauri::command]
async fn render_package(dir: String, formats: Vec<String>) -> Result<RenderResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conda = find_conda().ok_or(
            "conda was not found. Install Miniforge, then create the environment: conda env create -f environment.yml (in the package folder).",
        )?;
        let dir = PathBuf::from(dir);
        if !dir.join("analysis.R").is_file() {
            return Err(format!("{} has no analysis.R", dir.display()));
        }
        let formats: Vec<String> = formats.into_iter().filter(|f| ["png", "pdf", "svg", "rds", "html"].contains(&f.as_str())).collect();
        let mut cmd = std::process::Command::new(conda);
        cmd.args(["run", "-n", "synergyfinder", "Rscript", "analysis.R"])
            .current_dir(&dir)
            .env("SYNERGY_PACKAGE_DIR", &dir)
            .env("SYNERGY_FORMATS", formats.join(","));
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: a GUI app would otherwise open a console window for the whole R run
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let out = cmd
            .output()
            .map_err(|e| format!("Could not start R: {e}"))?;
        let log = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        std::fs::write(dir.join("results").join("render_log.txt"), &log).ok();
        let manifest = std::fs::read_to_string(dir.join("results").join("figure_manifest.csv")).unwrap_or_default();
        let count = |s: &str| manifest.lines().skip(1).filter(|l| l.split(',').any(|c| c.trim_matches('"') == s)).count();
        let tail: String = log.lines().rev().take(25).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        Ok(RenderResult {
            ok: out.status.success(),
            exit_code: out.status.code(),
            figures_ok: count("ok"),
            figures_skipped: count("skipped"),
            figures_failed: count("failed"),
            log_tail: tail,
        })
    })
    .await
    .map_err(|e| format!("Rendering stopped: {e}"))?
}

/// Save binary data (e.g. a PNG figure) with the native dialog.
#[tauri::command]
async fn save_bytes(app: AppHandle, suggested: String, bytes: Vec<u8>, extension: String) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter(extension.to_uppercase(), &[extension.as_str()])
        .set_file_name(&suggested)
        .blocking_save_file();
    let Some(fp) = picked else { return Ok(None) };
    let path = to_path(fp)?;
    write_atomic(&path, &bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Show a file or folder in the Finder.
#[tauri::command]
async fn reveal_path(path: String) -> Result<(), String> {
    // async: Tauri runs it off the main thread, so waiting for the file manager cannot freeze the window
    // Show the file in the system's file manager. (was: macOS `open -R` on every OS)
    if !Path::new(&path).exists() {
        return Err(format!("{path} is no longer there"));
    }
    #[cfg(target_os = "macos")]
    {
        let st = std::process::Command::new("open").arg("-R").arg(&path).status().map_err(|e| e.to_string())?;
        if !st.success() {
            return Err(format!("Finder could not show {path}"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        // explorer wants /select,"C:\path with spaces"; arg() would quote the whole argument instead
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path.replace('/', "\\")))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // no portable "select this file": open the folder that holds it
        let p = Path::new(&path);
        let folder = if p.is_dir() { p } else { p.parent().unwrap_or(p) };
        // Only a failure to start is reported. Without a recognised desktop environment xdg-open runs the file
        // manager in the foreground and returns when its window closes, so it is reaped on its own thread:
        // nothing waits for it here, and no defunct process is left behind.
        let mut child = std::process::Command::new("xdg-open").arg(folder).spawn().map_err(|e| format!("xdg-open: {e}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    Ok(())
}

#[tauri::command]
async fn save_text(app: AppHandle, suggested: String, text: String, extension: String) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter(extension.to_uppercase(), &[extension.as_str()])
        .set_file_name(&suggested)
        .blocking_save_file();
    let Some(fp) = picked else { return Ok(None) };
    let path = to_path(fp)?;
    write_atomic(&path, text.as_bytes())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Write built workbook bytes atomically: what save_xlsx does after the dialog (tests use the same path).
fn write_xlsx(path: &Path, bytes: &[u8]) -> Result<(), String> {
    write_atomic(path, bytes)
}

#[tauri::command]
async fn save_xlsx(app: AppHandle, suggested: String, workbook: xlsx::Workbook) -> Result<Option<String>, String> {
    // Build first: a workbook the writer rejects must fail before the user picks a file.
    let bytes = xlsx::write_workbook(&workbook)?;
    let picked = app
        .dialog()
        .file()
        .add_filter("Excel workbook", &["xlsx"])
        .set_file_name(&suggested)
        .blocking_save_file();
    let Some(fp) = picked else { return Ok(None) };
    let mut path = to_path(fp)?;
    if path.extension().map(|e| !e.eq_ignore_ascii_case("xlsx")).unwrap_or(true) {
        let mut s = path.into_os_string();
        s.push(".xlsx");
        path = PathBuf::from(s);
        if path.exists() {
            return Err(format!("{} already exists. Pick that file in the Save dialog to replace it.", path.display()));
        }
    }
    write_xlsx(&path, &bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![open_tdd, save_tdd, save_sidecar, save_text, save_xlsx, save_package, render_package, reveal_path, save_bytes])
        .run(tauri::generate_context!())
        .expect("error while running Tecan D300 Craft");
}

#[cfg(test)]
mod tests {
    use super::{cross_check, sidecar_path, write_sidecar, write_xlsx, xlsx};
    use std::path::{Path, PathBuf};

    #[test]
    fn package_paths_stay_inside_the_package_and_never_overwrite() {
        use super::{safe_relative, unique_dir, write_package, PackageFile};
        assert!(safe_relative("data/x.csv").is_ok());
        for bad in ["", "/etc/x", "../x", "data/../../x", "./x"] {
            assert!(safe_relative(bad).is_err(), "{bad}");
        }
        let root = std::env::temp_dir().join(format!("d300craft-pkg-{}", std::process::id()));
        std::fs::create_dir_all(root.join("pkg")).unwrap();
        assert_eq!(unique_dir(&root, "pkg"), root.join("pkg (2)"));
        let files = vec![PackageFile { path: "data/a.csv".into(), text: "x,y\n".into() }];
        write_package(&root.join("pkg"), &files).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("pkg/data/a.csv")).unwrap(), "x,y\n");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_protocol_saved_by_the_interface_passes_the_cross_check() {
        // D3 rebuilt by the experiment wizard and serialized by the UI in Chrome (canvas thumbnail, new revision).
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/roundtrip/craft-ui-d3.tdd");
        cross_check(&std::fs::read_to_string(p).unwrap()).unwrap();
    }

    #[test]
    fn sidecar_sits_next_to_the_protocol_and_must_be_a_json_object() {
        assert_eq!(sidecar_path(Path::new("/a/b/run 1.tdd")), PathBuf::from("/a/b/run 1.craft.json"));
        let dir = std::env::temp_dir().join(format!("d300craft-sidecar-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tdd = dir.join("exp.tdd");
        let p = write_sidecar(&tdd, "{\"version\":1}").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{\"version\":1}");
        write_sidecar(&tdd, "{\"version\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("exp.craft.backup.json")).unwrap(), "{\"version\":1}");
        assert!(write_sidecar(&tdd, "[1]").is_err());
        assert!(write_sidecar(&tdd, "not json").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn write_xlsx_writes_an_xlsx_file() {
        let wb: xlsx::Workbook = serde_json::from_str(
            r#"{ "sheets": [{ "name": "Wells", "freeze": [1, 0], "autofilter": true,
                  "columns": [{ "header": "Well", "width": 6 }, { "header": "Signal", "width": 10 }],
                  "rows": [["A1", 12345], ["A2", null]] }] }"#,
        )
        .unwrap();
        let dir = std::env::temp_dir().join(format!("d300-save-xlsx-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("out.xlsx");
        write_xlsx(&path, &xlsx::write_workbook(&wb).unwrap()).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(&bytes[..2], b"PK");
        assert!(!dir.join(".out.xlsx.d300tmp").exists(), "temporary file left behind");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Writes a workbook JSON (from tools/xlsx_roundtrip.mjs) to .xlsx for the openpyxl read-back check.
    /// Runs only when D300_XLSX_JSON and D300_XLSX_OUT are set (tools/xlsx_roundtrip.sh sets them).
    #[test]
    fn xlsx_from_json_env() {
        let (Ok(src), Ok(out)) = (std::env::var("D300_XLSX_JSON"), std::env::var("D300_XLSX_OUT")) else { return };
        let wb: xlsx::Workbook = serde_json::from_str(&std::fs::read_to_string(src).unwrap()).unwrap();
        write_xlsx(std::path::Path::new(&out), &xlsx::write_workbook(&wb).unwrap()).unwrap();
    }

    fn reference_files() -> Vec<PathBuf> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/reference");
        let mut out = vec![];
        for dir in [root.clone(), root.join("tecan_examples"), root.join("roundtrip")] {
            for e in std::fs::read_dir(dir).unwrap() {
                let p = e.unwrap().path();
                if p.extension().map(|x| x == "tdd").unwrap_or(false) {
                    out.push(p);
                }
            }
        }
        out
    }

    #[test]
    fn cross_check_accepts_every_reference_protocol() {
        let files = reference_files();
        assert!(files.len() >= 15, "expected the reference set, found {}", files.len());
        for p in files {
            let text = std::fs::read_to_string(&p).unwrap();
            cross_check(&text).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
        }
    }

    #[test]
    fn cross_check_rejects_text_the_engine_would_write_differently() {
        // positive control: a file the engine canonicalises differently must be refused
        let p = reference_files().into_iter().find(|p| p.ends_with("t01-setvalue-units.tdd")).unwrap();
        let text = std::fs::read_to_string(p).unwrap();
        let altered = text.replacen("<Fluid ID=\"0\">1</Fluid>", "<Fluid ID=\"0\">1.0</Fluid>", 1);
        assert_ne!(altered, text, "test setup: replacement must apply");
        assert!(cross_check(&altered).is_err());
        assert!(cross_check("not xml").is_err());
    }
}

#[cfg(test)]
mod zip_tests {
    use super::zip_dir;

    #[test]
    fn zip_dir_keeps_the_folder_as_top_entry_and_reads_back() {
        let base = std::env::temp_dir().join(format!("d300-zip-test-{}", std::process::id()));
        let dir = base.join("2026.08.28 pkg");
        std::fs::create_dir_all(dir.join("results")).unwrap();
        std::fs::write(dir.join("analysis.R"), b"# script\n").unwrap();
        std::fs::write(dir.join("results").join("a.csv"), b"x,y\n1,2\n").unwrap();
        let zip_path = base.join("2026.08.28 pkg.zip");
        zip_dir(&dir, &zip_path).unwrap();
        let mut ar = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let mut names: Vec<String> = (0..ar.len()).map(|i| ar.by_index(i).unwrap().name().unwrap().to_string()).collect();
        names.sort();
        assert_eq!(names, vec!["2026.08.28 pkg/analysis.R", "2026.08.28 pkg/results/a.csv"]);
        let mut s = String::new();
        std::io::Read::read_to_string(&mut ar.by_name("2026.08.28 pkg/results/a.csv").unwrap(), &mut s).unwrap();
        assert_eq!(s, "x,y\n1,2\n");
        std::fs::remove_dir_all(&base).ok();
    }
}
