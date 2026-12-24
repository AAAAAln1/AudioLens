//! 通过调用进程的独占标准流做有限时长实机诊断。没有网络监听、文件输入或采集权限。
use super::{emit, Control, Devices, Fault, Request, Result};
use audiolens_engine::{console::Console, playback::run_with_graph, transaction::Command};
use serde_json::json;
use std::io::{self, BufRead, Read};
use std::sync::{mpsc, Arc};
use std::time::Duration;

const MAX_LINE: u64 = 65536;

fn read_commands(sender: mpsc::SyncSender<Result<Command>>) {
    let mut stream = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        let read = (&mut stream)
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut line);
        match read {
            Ok(0) | Err(_) => return,
            Ok(n) if n > MAX_LINE as usize || !line.ends_with(b"\n") => {
                let _ = sender.send(Err(Fault::InvalidParam));
                return;
            }
            _ => {}
        }
        let cmd = serde_json::from_slice(&line).map_err(|_| Fault::InvalidParam);
        if sender.send(cmd).is_err() {
            return;
        }
    }
}

fn process(
    mut client: Console,
    epoch: u32,
    rate: u32,
    audio: &std::thread::JoinHandle<Result<audiolens_engine::playback::Trace>>,
) -> Result<()> {
    let (tx, rx) = mpsc::sync_channel(16);
    std::thread::spawn(move || read_commands(tx));
    emit(
        &json!({"status":"ready", "sessionId":"silence", "epoch":epoch,
        "revision":client.revision(), "rate":rate, "channelId":"main"}),
    )?;
    while !audio.is_finished() {
        if let Some(receipt) = client.poll()? {
            emit(&receipt)?;
        }
        match rx.recv_timeout(Duration::from_millis(1)) {
            Ok(command) => match command.and_then(|command| client.submit(command)) {
                Ok(receipt) => emit(&receipt)?,
                Err(reason) => emit(
                    &json!({"status":"rejected", "reasonCode":reason, "revision":client.revision()}),
                )?,
            },
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    if let Some(receipt) = client.poll()? {
        emit(&receipt)?;
    }
    Ok(())
}

pub fn serve(output: String, seconds: u32) -> Result<()> {
    let control = Arc::new(Control::default());
    let remote = control.clone();
    let (tx, rx) = mpsc::sync_channel(1);
    let audio = std::thread::spawn(move || {
        let devices = Devices::new()?;
        let request = Request {
            output: &output,
            input: None,
            monitor_confirmed: false,
            seconds,
            short: false,
        };
        run_with_graph(&devices, request, &remote, |graph, info, epoch| {
            let console = graph.connect("silence", u64::from(epoch))?;
            tx.send((console, epoch, info.current.format.rate))
                .map_err(|_| Fault::Internal)
        })
    });
    let run = match rx.recv_timeout(Duration::from_secs(10)) {
        Ok((client, epoch, rate)) => process(client, epoch, rate, &audio),
        Err(_) => Err(Fault::Timeout),
    };
    control.stop();
    let trace = audio.join().map_err(|_| Fault::Internal)??;
    emit(&trace)?;
    run?;
    trace.error.map_or(Ok(()), Err)
}
