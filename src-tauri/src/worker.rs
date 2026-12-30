use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager};

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>;

#[derive(Default)]
pub struct Runtime(Mutex<Option<Arc<Worker>>>);

impl Runtime {
    pub fn worker(&self, app: &AppHandle) -> Result<Arc<Worker>, String> {
        let mut slot = self.0.lock().map_err(|error| error.to_string())?;
        if let Some(worker) = slot
            .as_ref()
            .filter(|worker| !worker.closed.load(Ordering::Acquire))
        {
            return Ok(Arc::clone(worker));
        }

        let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("Burger workspace");
        let development = workspace.join("backend/dist/index.js");
        let resources = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        let bundled = resources.join("backend/index.js");
        let runtime = resources.join(if cfg!(windows) {
            "runtime/node.exe"
        } else {
            "runtime/node"
        });
        let installed = runtime.is_file() || !workspace.join("package.json").is_file();
        let script = if installed && bundled.is_file() {
            bundled
        } else {
            development
        };
        if !script.is_file() {
            return Err("Burger’s Node backend needs to be built with npm run build.".into());
        }

        let directory = env::var_os("BURGER_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if !installed {
                    workspace.join("data")
                } else {
                    app.path()
                        .app_local_data_dir()
                        .unwrap_or_else(|_| env::temp_dir().join("Burger"))
                        .join("data")
                }
            });
        let worker = Arc::new(Worker::start(&script, &directory, &runtime)?);
        *slot = Some(Arc::clone(&worker));
        Ok(worker)
    }

    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.0.lock() {
            if let Some(worker) = slot.take() {
                worker.stop();
            }
        }
    }
}

pub struct Worker {
    child: Mutex<Child>,
    input: Mutex<Option<ChildStdin>>,
    pending: Pending,
    closed: Arc<AtomicBool>,
    next_id: AtomicU64,
}

impl Worker {
    fn start(script: &Path, directory: &Path, runtime: &Path) -> Result<Self, String> {
        let node = if runtime.is_file() {
            runtime.to_owned()
        } else {
            env::var_os("ProgramFiles")
                .map(|path| PathBuf::from(path).join("nodejs/node.exe"))
                .filter(|path| path.is_file())
                .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" }))
        };
        let mut command = Command::new(node);
        if runtime.is_file() {
            command.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
        }
        command
            .arg(script)
            .arg(directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }

        let mut child = command
            .spawn()
            .map_err(|error| format!("Could not start Burger’s Node backend: {error}"))?;
        let input = child.stdin.take().expect("Burger worker stdin is piped");
        let output = child.stdout.take().expect("Burger worker stdout is piped");
        let pending: Pending = Arc::default();
        let requests = Arc::clone(&pending);
        let closed = Arc::new(AtomicBool::new(false));
        let reader_closed = Arc::clone(&closed);

        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(id) = message.get("id").and_then(Value::as_u64) else {
                    continue;
                };
                let sender = requests
                    .lock()
                    .ok()
                    .and_then(|mut pending| pending.remove(&id));
                if let Some(sender) = sender {
                    let result = match message.get("error").and_then(Value::as_str) {
                        Some(error) => Err(error.to_owned()),
                        None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = sender.send(result);
                }
            }
            reader_closed.store(true, Ordering::Release);
            if let Ok(mut pending) = requests.lock() {
                for (_, sender) in pending.drain() {
                    let _ = sender.send(Err(
                        "Burger’s backend stopped. Try again to restart it.".into()
                    ));
                }
            }
        });

        Ok(Self {
            child: Mutex::new(child),
            input: Mutex::new(Some(input)),
            pending,
            closed,
            next_id: AtomicU64::new(1),
        })
    }

    pub fn call(&self, method: &str, params: Value) -> Reply {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({ "id": id, "method": method, "params": params });
        let (sender, receiver) = mpsc::channel();
        self.pending
            .lock()
            .map_err(|error| error.to_string())?
            .insert(id, sender);

        let delivery = self
            .input
            .lock()
            .map_err(|error| error.to_string())
            .and_then(|mut pipe| {
                let input = pipe
                    .as_mut()
                    .ok_or_else(|| "Burger’s backend is closed.".to_string())?;
                writeln!(input, "{payload}")
                    .and_then(|_| input.flush())
                    .map_err(|error| error.to_string())
            });
        let timeout = if method == "ask" {
            255
        } else if method == "speak" {
            110
        } else {
            24
        };
        let result = delivery
            .and_then(|()| {
                receiver
                    .recv_timeout(Duration::from_secs(timeout))
                    .map_err(|_| "Burger’s backend timed out.".to_string())
            })
            .and_then(|answer| answer);
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
        result
    }

    fn stop(&self) {
        if let Ok(mut input) = self.input.lock() {
            input.take();
        }
        if let Ok(mut child) = self.child.lock() {
            for _ in 0..15 {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(30));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}
