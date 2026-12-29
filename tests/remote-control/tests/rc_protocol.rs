use rc_proto::proto::Msg;

/// Fixed wire fixtures catch protocol changes even when encode and decode
/// change together. Msg::encode includes the length prefix; decode excludes it.
#[test]
fn heartbeat_wire_format_is_compatible() {
    let timestamp = 0x0102_0304_0506_0708;
    let cases = [
        (Msg::Ping { t_us: timestamp }, [0, 0, 0, 9, 8, 1, 2, 3, 4, 5, 6, 7, 8]),
        (Msg::Pong { t_us: timestamp }, [0, 0, 0, 9, 9, 1, 2, 3, 4, 5, 6, 7, 8]),
    ];

    for (message, expected_frame) in cases {
        assert_eq!(message.encode(), expected_frame, "heartbeat tag, length prefix, or timestamp byte order changed for {message:?}");

        let payload = &expected_frame[4..];
        assert_eq!(
            Msg::decode(payload).expect("the known heartbeat payload must decode"),
            message,
            "the known heartbeat payload decoded to a different message"
        );

        for len in 0..payload.len() {
            assert!(Msg::decode(&payload[..len]).is_err(), "truncated heartbeat payload of {len} bytes was accepted for {message:?}");
        }
    }
}

/// Resolution requests alter the desktop, unlike Quality's video-only size limits.
#[test]
fn temporary_desktop_resolution_has_fixed_framing_and_rejects_invalid_sizes() {
    let request = Msg::SetDesktopResolution { width: 1920, height: 1080 };
    let expected = [0, 0, 0, 5, 103, 7, 128, 4, 56];
    assert_eq!(request.encode(), expected);
    assert_eq!(Msg::decode(&expected[4..]).unwrap(), request);
    for body in [&[103, 7, 128, 4][..], &[103, 0, 0, 4, 56], &[103, 7, 128, 4, 56, 0]] {
        assert!(Msg::decode(body).is_err());
    }
    let reply = Msg::DesktopResolutionResult { width: 1920, height: 1080, error: String::new() };
    let expected = [0, 0, 0, 7, 104, 7, 128, 4, 56, 0, 0];
    assert_eq!(reply.encode(), expected);
    assert_eq!(Msg::decode(&expected[4..]).unwrap(), reply);
    let failed = Msg::DesktopResolutionResult { width: 1600, height: 900, error: "unsupported mode".into() };
    assert_eq!(Msg::decode(&failed.encode()[4..]).unwrap(), failed);
}

#[test]
fn desktop_resolution_capability_is_advertised_without_changing_legacy_info_layout() {
    use rc_proto::proto::{INFO_DESKTOP_RESOLUTION_SUPPORTED, Streaming};
    let info = |supported| Msg::Info {
        width: 1280,
        height: 1024,
        encoder: "test".into(),
        streaming: Streaming { desktop_resolution_supported: supported, ..Default::default() },
    };
    let legacy = info(false).encode();
    let modern = info(true).encode();
    assert_eq!(legacy.len(), modern.len());
    assert_eq!(*modern.last().unwrap(), *legacy.last().unwrap() | INFO_DESKTOP_RESOLUTION_SUPPORTED);
    assert_eq!(Msg::decode(&modern[4..]).unwrap(), info(true));
    assert_eq!(Msg::decode(&legacy[4..]).unwrap(), info(false));
}
