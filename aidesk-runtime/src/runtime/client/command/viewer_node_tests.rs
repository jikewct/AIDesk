use crate::ViewOptions;
use aidesk_rc::{Viewer, ViewerOptions};
use clap::Parser;
use std::{path::Path, sync::Arc};

const TARGET: &str = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const KEY: &str = "device.key";

fn parse(extra: &[&str]) -> Result<ViewerOptions, clap::Error> {
    ViewerOptions::try_parse_from(["view", TARGET, "--key", KEY].into_iter().chain(extra.iter().copied()))
}

#[test]
fn desktop_options_after_parent_setup() {
    let options =
        parse(&["--name=-Office", "--device-code=0012345678", "--desktop-resolution", "1920x1080", "--viewer-log", "debug"]).unwrap();
    assert_eq!(options.name.as_deref(), Some("-Office"));
    assert_eq!(options.device_code.as_deref(), Some("0012345678"));
    assert_eq!(options.desktop_resolution.as_deref(), Some("1920x1080"));
    assert!(!options.uses_stdin());
}

#[test]
fn cli_arguments_keep_restrictions_on_refresh() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let args =
        ViewOptions { addr: vec!["127.0.0.1:10".parse().unwrap()], no_public: true, view_only: true, fps: Some(30), ..Default::default() }
            .arguments(TARGET, "Office", "0012345678", Path::new(KEY));
    let options = ViewerOptions::try_parse_from(std::iter::once("view".into()).chain(args)).unwrap();
    assert!(options.view_only);
    assert_eq!(options.fps, Some(30));
    let calls = AtomicUsize::new(0);
    let viewer = Viewer::before_run(
        options,
        Path::new(KEY),
        Arc::new(move |command| {
            assert_eq!(command, format!("dial\t{TARGET}"));
            let port = 20 + calls.fetch_add(1, Ordering::Relaxed);
            Ok(format!("ok\t127.0.0.1:{port}\t\t\t1\tOffice"))
        }),
    )
    .unwrap();
    for port in [20, 21] {
        let plan = viewer.before_connect().unwrap();
        assert!(!plan.public);
        assert_eq!(plan.addrs, [([127, 0, 0, 1], 10).into(), ([127, 0, 0, 1], port).into()]);
    }
}

#[test]
fn rejects_native_lobby_and_invalid_window_arguments() {
    assert!(ViewerOptions::try_parse_from(["view", TARGET]).is_err());
    for args in [
        &["--standalone"][..],
        &["--proof-stdin"],
        &["--managed"],
        &["--relay-only"],
        &["--via", "https://example.org"],
        &["--relay", "https://example.org"],
        &["--view-only", "--desktop-resolution", "1920x1080"],
        &["--popout-pipe"],
        &["--private-display"],
    ] {
        assert!(parse(args).is_err(), "{args:?}");
    }
    assert!(!parse(&["--display", "1"]).unwrap().uses_stdin());
    assert!(parse(&["--display", "1", "--parent", "42", "--popout-pipe"]).unwrap().uses_stdin());
}

#[test]
fn mismatched_identity_never_requests_a_plan() {
    assert!(Viewer::before_run(parse(&[]).unwrap(), Path::new("other.key"), Arc::new(|_| panic!("unexpected Host request"))).is_err());
}

#[test]
fn host_failure_or_invalid_plan_has_no_fallback() {
    for reply in [None, Some("error\tdenied"), Some("ok\t\t\t"), Some("ok\t\t\t\t2"), Some("ok\tbad\t\t\t1")] {
        let viewer = Viewer::before_run(
            parse(&["--addr", "127.0.0.1:10"]).unwrap(),
            Path::new(KEY),
            Arc::new(move |_| reply.map(str::to_owned).ok_or_else(|| anyhow::anyhow!("Host unavailable"))),
        )
        .unwrap();
        assert!(viewer.before_connect().is_err());
    }
}

#[test]
fn host_restrictions_and_relay_roles_are_preserved() {
    let viewer = Viewer::before_run(
        parse(&[]).unwrap(),
        Path::new(KEY),
        Arc::new(|_| Ok("ok\t\thttps://peer.example.org/\thttps://own.example.org/\t0".into())),
    )
    .unwrap();
    let plan = viewer.before_connect().unwrap();
    assert!(!plan.public);
    assert_eq!(plan.via[0].host_str().unwrap().trim_end_matches('.'), "peer.example.org");
    assert_eq!(plan.own[0].host_str().unwrap().trim_end_matches('.'), "own.example.org");
}
