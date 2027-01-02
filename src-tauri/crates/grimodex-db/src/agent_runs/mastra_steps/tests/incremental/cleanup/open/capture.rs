use super::Warnings;
use std::sync::Once;
use tracing::span::{Attributes, Id, Record};
use tracing::subscriber::Interest;
use tracing::{Event, Metadata, Subscriber};

// 先に発行したスレッドの判定を固定せず、発行ごとにそのスレッドの購読者に委ねる。
struct PerThreadInterest;

impl Subscriber for PerThreadInterest {
    fn register_callsite(&self, _: &'static Metadata<'static>) -> Interest {
        Interest::sometimes()
    }
    fn enabled(&self, _: &Metadata<'_>) -> bool {
        false
    }
    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }
    fn record(&self, _: &Id, _: &Record<'_>) {}
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}
    fn event(&self, _: &Event<'_>) {}
}

pub(super) fn warnings_during(f: impl FnOnce()) -> Warnings {
    static INIT: Once = Once::new();
    INIT.call_once(|| tracing::subscriber::set_global_default(PerThreadInterest).unwrap());
    let warnings = Warnings::default();
    tracing::subscriber::with_default(warnings.clone(), f);
    warnings
}

fn shared_warning(reason: &str) {
    tracing::warn!(reason);
}

#[test]
fn 別スレッドが先に使った発行箇所でも自分の警告だけを記録する() {
    let warnings = warnings_during(|| {
        std::thread::scope(|scope| {
            scope.spawn(|| shared_warning("other"));
        });
        shared_warning("shared");
        tracing::warn!(reason = "local");
    });
    let lines = warnings.0.lock().unwrap();
    assert_eq!(
        lines.as_slice(),
        ["reason=\"shared\" ", "reason=\"local\" "]
    );
}
