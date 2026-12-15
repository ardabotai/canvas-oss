use nova_cast::cli::{execute, read_stdin};
use nova_cast::connector::{Connector, LiveCast};
use nova_cast::http::ReqwestHttp;
use nova_cast::secrets;
use nova_cast::store::{default_state_dir, Store};

fn main() {
    let code = match run() {
        Ok(()) => 0,
        Err(_) => 1,
    };
    std::process::exit(code);
}

fn run() -> Result<(), ()> {
    let raw_command = std::env::args().nth(1).unwrap_or_default();
    let command = if raw_command.starts_with("display-") {
        raw_command.replace('-', "_")
    } else {
        raw_command
    };
    if matches!(command.as_str(), "--help" | "-h" | "help") {
        print!("{}", nova_cast::host::HELP);
        println!("Cloud displays: display-connect --screen NAME --pairing-file PRIVATE_FILE --computer NAME; display-screens; display-status --screen NAME; display-doctor --screen NAME; display-draft --screen NAME --file page.html; display-publish --screen NAME --draft ID --version N --review visual; display-script --screen NAME --file update.js; display-browser --screen NAME -- UPSTREAM_AGENT_BROWSER_ARGUMENTS (direct native CLI, all commands/options); display-browser-access --screen NAME (private standalone launcher/config); display-browser --screen NAME --action canvas; display-tools; display-control < request.json; display-preview < request.json; display-stop; display-setup. JSON stdin and underscore command names are also supported. Canvas actions use this CLI; browser actions also support the private standalone upstream launcher. No direct device/LAN connection is needed.");
        return Ok(());
    }
    if matches!(command.as_str(), "--version" | "-V") {
        let name = std::env::args()
            .next()
            .and_then(|p| {
                std::path::Path::new(&p)
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| "canvas".into());
        let name = if name == "canvas" {
            "canvas"
        } else {
            "nova-cast"
        };
        println!("{} {}", name, env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if command == "__sink_supervise" {
        return read_stdin(16_384)
            .and_then(nova_cast::sink::supervise)
            .map_err(|_| ());
    }
    if command == "__sink_run" {
        nova_cast_sink::app::run_cli();
        return Ok(());
    }
    if command == "__host_supervise" {
        return read_stdin(16_384)
            .and_then(nova_cast::host::supervise)
            .map_err(|error| {
                eprintln!("{}", secrets::stringify(error.to_json()));
            });
    }
    // Internal local-only driver for the optional private-control sidecar.
    // It is deliberately absent from remote agent/MCP tool discovery.
    if command == "__host_browser" {
        return match read_stdin(16_384).and_then(|args| nova_cast::host::run("host_browser", &args))
        {
            Ok(result) => {
                println!("{}", secrets::tool_result(result));
                Ok(())
            }
            Err(error) => fail(error.to_json()),
        };
    }
    if command == "host_stream" {
        return nova_cast::host::exec_stream().map_err(|error| {
            eprintln!("{}", secrets::stringify(error.to_json()));
        });
    }

    if command == "display_browser" && std::env::args().skip(2).any(|arg| arg == "--") {
        return nova_cast::display::exec_browser(std::env::args().skip(2).collect()).map_err(
            |error| {
                eprintln!("{}", secrets::stringify(error.to_json()));
            },
        );
    }

    if command.starts_with("display_") {
        let args = nova_cast::display::input();
        return match args.and_then(|args| nova_cast::display::run(&command, args)) {
            Ok(value) => {
                println!("{}", secrets::tool_result(value));
                Ok(())
            }
            Err(error) => fail(error.to_json()),
        };
    }
    if command.starts_with("receiver_") {
        return match read_stdin(350_000).and_then(|args| nova_cast::receiver::run(&command, args)) {
            Ok(result) => {
                println!("{}", secrets::tool_result(result));
                Ok(())
            }
            Err(error) => fail(error.to_json()),
        };
    }

    let origin = std::env::var("NOVA_ORIGIN").unwrap_or_else(|_| "https://nova.ardabot.ai".into());
    let (mut store, _lock) = match Store::open_locked(default_state_dir()) {
        Ok(locked) => locked,
        Err(err) => return fail(err.to_json()),
    };
    let http = match ReqwestHttp::new() {
        Ok(http) => http,
        Err(err) => return fail(err.to_json()),
    };
    let mut connector = match Connector::new(&mut store, &origin, http, LiveCast) {
        Ok(connector) => connector,
        Err(err) => return fail(err.to_json()),
    };
    if command == "mcp" {
        return nova_cast::mcp::serve(&mut connector).map_err(|_| ());
    }
    let args = match read_stdin(350_000) {
        Ok(args) => args,
        Err(err) => return fail(err.to_json()),
    };
    match execute(&mut connector, &command, args) {
        Ok(result) => {
            println!("{}", secrets::tool_result(result));
            Ok(())
        }
        Err(err) => fail(err.to_json()),
    }
}

fn fail(value: serde_json::Value) -> Result<(), ()> {
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        eprintln!("{}", secrets::stringify(value));
    } else {
        println!("{}", secrets::stringify(value));
    }
    Err(())
}
