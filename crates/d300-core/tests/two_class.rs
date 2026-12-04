//! A well in normalization groups of two fluid classes: the Rust engine gives the same numbers as
//! src/dispense.js (expected values printed by the JS engine for tests/fixtures/two-class-normalization.tdd:
//! a DMSO "to highest class volume" group and an aqueous "to total volume 51000 nL" group on A1-A3).
use d300_core::dispense::{compute_protocol, Warning};
use d300_core::tdd::{parse_tdd, WellKey};

#[test]
fn two_class_top_ups_match_the_js_engine() {
    let protocol = parse_tdd(include_str!("fixtures/two-class-normalization.tdd")).unwrap();
    let wells = &compute_protocol(&protocol)[0].wells;
    // (column, normalization, total volume, DMSO fraction, per-class top-ups, flagged)
    let expected: [(u32, f64, f64, f64, &[(i64, f64)], bool); 3] = [
        (0, 739.76, 51000.0, 0.00500392156862745, &[(1, 739.76)], false),
        (1, 943.6, 50999.76, 0.0049333565491288586, &[(0, 246.4), (1, 697.2)], true),
        (2, 989.84, 50999.92, 0.004925497922349682, &[(0, 251.2), (1, 738.64)], true),
    ];
    for (c, norm, total, dmso, by_class, flagged) in expected {
        let r = &wells[&WellKey(0, c)];
        assert!((r.normalization - norm).abs() < 1e-9, "A{} normalization {}", c + 1, r.normalization);
        assert!((r.total_volume - total).abs() < 1e-9, "A{} total {}", c + 1, r.total_volume);
        assert!((r.dmso_fraction - dmso).abs() < 1e-15, "A{} DMSO {}", c + 1, r.dmso_fraction);
        assert_eq!(r.normalization_by_class.len(), by_class.len());
        for ((cid, v), (ecid, ev)) in r.normalization_by_class.iter().zip(by_class) {
            assert_eq!(cid, ecid);
            assert!((v - ev).abs() < 1e-9, "A{} class {} top-up {}", c + 1, cid, v);
        }
        assert_eq!(r.warnings.iter().any(|w| matches!(w, Warning::TwoNormalizations)), flagged);
    }
}

/// The total-volume group comes FIRST in the file and its wells carry a DMSO top-up of another group: the
/// engine computes class groups first, and "to highest total" equalises the wells (values from the JS engine).
#[test]
fn highest_total_after_class_top_ups_matches_the_js_engine() {
    let protocol = parse_tdd(include_str!("fixtures/two-class-highest-total.tdd")).unwrap();
    let wells = &compute_protocol(&protocol)[0].wells;
    let expected: [(u32, f64, f64, f64); 3] = [
        (0, 0.0, 50251.2, 0.004998885598751871),
        (1, 246.4, 50251.6, 0.005006805753448647),
        (2, 226.8, 50252.0, 0.0),
    ];
    for (c, norm, total, dmso) in expected {
        let r = &wells[&WellKey(0, c)];
        assert!((r.normalization - norm).abs() < 1e-9, "A{} normalization {}", c + 1, r.normalization);
        assert!((r.total_volume - total).abs() < 1e-9, "A{} total {}", c + 1, r.total_volume);
        assert!((r.dmso_fraction - dmso).abs() < 1e-15, "A{} DMSO {}", c + 1, r.dmso_fraction);
    }
}
