use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::{Mutex, TryLockError},
};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct WorkLimits {
    pub max_turns: Option<u32>,
    pub max_minutes: Option<u32>,
    pub max_budget_usd: Option<f64>,
    pub keep_days: u32,
}

impl Default for WorkLimits {
    fn default() -> Self {
        Self {
            max_turns: None,
            max_minutes: None,
            max_budget_usd: None,
            keep_days: 90,
        }
    }
}

/// One change at a time, held while the person is asked: two saves never share the temporary file, what they agreed
/// to is still the change that is saved, and a page that keeps saving cannot pile up questions.
pub static CHANGING: Mutex<()> = Mutex::new(());

impl WorkLimits {
    /// The contract's ranges (desktop.ts `workLimits`, the Bridge's `runLimits`).
    pub fn valid(&self) -> bool {
        self.max_turns
            .is_none_or(|turns| (1..=10_000).contains(&turns))
            && self
                .max_minutes
                .is_none_or(|minutes| (1..=7 * 24 * 60).contains(&minutes))
            && self
                .max_budget_usd
                .is_none_or(|usd| usd.is_finite() && usd > 0.0 && usd <= 10_000.0)
            && (1..=3650).contains(&self.keep_days)
    }

    pub fn load(path: &Path) -> Self {
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(Self::valid)
            .unwrap_or_default()
    }

    /// Out of range: `invalid` and the file is left as it was. Otherwise a 0600 temporary file in the same folder is
    /// written, flushed and renamed over the old one, so the Bridge never reads half a file.
    fn save(&self, path: &Path) -> Result<(), &'static str> {
        if !self.valid() {
            return Err("invalid");
        }
        self.write(path).map_err(|_| "refused")
    }

    pub fn change(
        self,
        path: &Path,
        changing: &Mutex<()>,
        ask: impl FnOnce(&str) -> Result<(), &'static str>,
    ) -> Result<Self, &'static str> {
        if !self.valid() {
            return Err("invalid");
        }
        let _changing = match changing.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return Err("refused"),
        };
        if let Some(question) = self.question(&Self::load(path)) {
            ask(&question)?;
        }
        self.save(path)?;
        Ok(self)
    }

    /// What the person is asked: every change that widens a limit or deletes records, with the old and the new value.
    /// None when the change only narrows.
    fn question(&self, before: &Self) -> Option<String> {
        let mut lines = Vec::new();
        if self.keep_days < before.keep_days {
            lines.push(format!(
                "對話紀錄保存從 {} 天改成 {} 天：超過 {} 天沒再用的對話會從這台 Mac 刪除，救不回來。",
                before.keep_days, self.keep_days, self.keep_days
            ));
        }
        let (mut raised, mut cleared) = (Vec::new(), Vec::new());
        for (name, unit, old, new) in [
            (
                "最多回合",
                "回合",
                before.max_turns.map(f64::from),
                self.max_turns.map(f64::from),
            ),
            (
                "最長時間",
                "分鐘",
                before.max_minutes.map(f64::from),
                self.max_minutes.map(f64::from),
            ),
            (
                "最多花費",
                "美元",
                before.max_budget_usd,
                self.max_budget_usd,
            ),
        ] {
            match (old, new) {
                (Some(old), None) => cleared.push(format!("{name}（原本 {old} {unit}）")),
                (Some(old), Some(new)) if new > old => {
                    raised.push(format!("{name}從 {old} {unit}改成 {new} {unit}"));
                }
                _ => {}
            }
        }
        if !raised.is_empty() {
            lines.push(format!("每件工作的上限調高：{}。", raised.join("、")));
        }
        if !cleared.is_empty() {
            lines.push(format!("每件工作的上限改成不限：{}。", cleared.join("、")));
        }
        (!lines.is_empty()).then(|| lines.join("\n\n"))
    }

    fn write(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        let temporary = path.with_extension("json.tmp");
        match fs::remove_file(&temporary) {
            Err(problem) if problem.kind() != io::ErrorKind::NotFound => return Err(problem),
            _ => {}
        }
        let written = (|| {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temporary)?;
            // The umask can only take bits away; make sure it is exactly 0600.
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.write_all(&serde_json::to_vec_pretty(self)?)?;
            file.sync_all()?;
            fs::rename(&temporary, path)
        })();
        if written.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        written
    }
}

#[cfg(test)]
mod tests {
    use super::WorkLimits;
    use std::{os::unix::fs::PermissionsExt, sync::Mutex};

    fn folder(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("br-work-limits-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_file_is_what_the_bridge_reads() {
        // apps/bridge/src/local-scope.ts runLimits: these keys, null for no limit, keep_days 90 by default.
        let json = serde_json::to_value(WorkLimits::default()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "max_turns": null, "max_minutes": null, "max_budget_usd": null, "keep_days": 90 })
        );
        let set = WorkLimits {
            max_turns: Some(40),
            max_budget_usd: Some(2.5),
            ..WorkLimits::default()
        };
        assert_eq!(
            serde_json::to_value(&set).unwrap(),
            serde_json::json!({ "max_turns": 40, "max_minutes": null, "max_budget_usd": 2.5, "keep_days": 90 })
        );
    }

    #[test]
    fn saves_atomically_only_for_this_user() {
        let dir = folder("save");
        let path = dir.join("work-limits.json");
        assert_eq!(WorkLimits::load(&path), WorkLimits::default());
        let set = WorkLimits {
            max_minutes: Some(120),
            keep_days: 30,
            ..WorkLimits::default()
        };
        set.save(&path).unwrap();
        assert_eq!(WorkLimits::load(&path), set);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "work-limits.json must be 0600, was {mode:o}");
        let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            dir_mode, 0o700,
            "a new folder must be 0700, was {dir_mode:o}"
        );
        assert!(!path.with_extension("json.tmp").exists());
        // A leftover temporary file from a crash does not stop the next save.
        std::fs::write(path.with_extension("json.tmp"), b"half").unwrap();
        WorkLimits::default().save(&path).unwrap();
        assert_eq!(WorkLimits::load(&path), WorkLimits::default());
        assert!(!path.with_extension("json.tmp").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn out_of_range_is_refused_and_the_file_is_kept() {
        let dir = folder("invalid");
        let path = dir.join("work-limits.json");
        let kept = WorkLimits {
            max_turns: Some(12),
            ..WorkLimits::default()
        };
        kept.save(&path).unwrap();
        for bad in [
            WorkLimits {
                max_turns: Some(0),
                ..WorkLimits::default()
            },
            WorkLimits {
                max_turns: Some(10_001),
                ..WorkLimits::default()
            },
            WorkLimits {
                max_minutes: Some(7 * 24 * 60 + 1),
                ..WorkLimits::default()
            },
            WorkLimits {
                max_budget_usd: Some(0.0),
                ..WorkLimits::default()
            },
            WorkLimits {
                max_budget_usd: Some(f64::NAN),
                ..WorkLimits::default()
            },
            WorkLimits {
                max_budget_usd: Some(10_000.5),
                ..WorkLimits::default()
            },
            WorkLimits {
                keep_days: 0,
                ..WorkLimits::default()
            },
            WorkLimits {
                keep_days: 3651,
                ..WorkLimits::default()
            },
        ] {
            assert_eq!(bad.save(&path), Err("invalid"), "{bad:?}");
        }
        assert_eq!(WorkLimits::load(&path), kept);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Saves `after` over `before`; the questions asked and the outcome, with the person answering `answer`.
    fn changed(
        name: &str,
        before: &WorkLimits,
        after: &WorkLimits,
        answer: Result<(), &'static str>,
    ) -> (Vec<String>, Result<WorkLimits, &'static str>, WorkLimits) {
        let dir = folder(name);
        let path = dir.join("work-limits.json");
        before.save(&path).unwrap();
        let mut asked = Vec::new();
        let outcome = after.clone().change(&path, &Mutex::new(()), |question| {
            // Asked before anything is written.
            assert_eq!(&WorkLimits::load(&path), before);
            asked.push(question.to_string());
            answer
        });
        let now = WorkLimits::load(&path);
        std::fs::remove_dir_all(dir).unwrap();
        (asked, outcome, now)
    }

    fn all_set() -> WorkLimits {
        WorkLimits {
            max_turns: Some(40),
            max_minutes: Some(120),
            max_budget_usd: Some(2.5),
            keep_days: 90,
        }
    }

    #[test]
    fn keeping_records_for_fewer_days_asks_first() {
        let after = WorkLimits {
            keep_days: 30,
            ..all_set()
        };
        let (asked, outcome, now) = changed("fewer-yes", &all_set(), &after, Ok(()));
        assert_eq!(
            asked,
            ["對話紀錄保存從 90 天改成 30 天：超過 30 天沒再用的對話會從這台 Mac 刪除，救不回來。"]
        );
        assert_eq!(outcome, Ok(after.clone()));
        assert_eq!(now, after);
        for refusal in ["refused", "computer_use_running"] {
            let (asked, outcome, now) = changed("fewer-no", &all_set(), &after, Err(refusal));
            assert_eq!(asked.len(), 1);
            assert_eq!(outcome, Err(refusal));
            assert_eq!(now, all_set(), "nothing is written without a yes");
        }
        // Without a file the Bridge keeps 90 days, so fewer than that is asked about too.
        let dir = folder("fewer-no-file");
        let path = dir.join("work-limits.json");
        let first = WorkLimits {
            keep_days: 89,
            ..WorkLimits::default()
        };
        assert_eq!(
            first.change(&path, &Mutex::new(()), |_| Err("refused")),
            Err("refused")
        );
        assert!(!path.exists());
    }

    #[test]
    fn clearing_any_limit_asks_first() {
        for (name, after, says) in [
            (
                "turns",
                WorkLimits {
                    max_turns: None,
                    ..all_set()
                },
                "每件工作的上限改成不限：最多回合（原本 40 回合）。",
            ),
            (
                "minutes",
                WorkLimits {
                    max_minutes: None,
                    ..all_set()
                },
                "每件工作的上限改成不限：最長時間（原本 120 分鐘）。",
            ),
            (
                "budget",
                WorkLimits {
                    max_budget_usd: None,
                    ..all_set()
                },
                "每件工作的上限改成不限：最多花費（原本 2.5 美元）。",
            ),
        ] {
            let (asked, outcome, now) = changed(name, &all_set(), &after, Err("refused"));
            assert_eq!(asked, [says]);
            assert_eq!(outcome, Err("refused"));
            assert_eq!(now, all_set());
        }
        // Everything at once is one question.
        let after = WorkLimits {
            keep_days: 1,
            ..WorkLimits::default()
        };
        let (asked, _, _) = changed("everything", &all_set(), &after, Ok(()));
        assert_eq!(asked.len(), 1);
        for part in ["改成 1 天", "40 回合", "120 分鐘", "2.5 美元"] {
            assert!(asked[0].contains(part), "{part}: {}", asked[0]);
        }
    }

    #[test]
    fn raising_any_limit_asks_first() {
        for (name, after, says) in [
            (
                "raise-turns",
                WorkLimits {
                    max_turns: Some(41),
                    ..all_set()
                },
                "每件工作的上限調高：最多回合從 40 回合改成 41 回合。",
            ),
            (
                "raise-minutes",
                WorkLimits {
                    max_minutes: Some(10_080),
                    ..all_set()
                },
                "每件工作的上限調高：最長時間從 120 分鐘改成 10080 分鐘。",
            ),
            (
                "raise-budget",
                WorkLimits {
                    max_budget_usd: Some(2.51),
                    ..all_set()
                },
                "每件工作的上限調高：最多花費從 2.5 美元改成 2.51 美元。",
            ),
        ] {
            let (asked, outcome, now) = changed(name, &all_set(), &after, Err("refused"));
            assert_eq!(asked, [says]);
            assert_eq!(outcome, Err("refused"));
            assert_eq!(now, all_set(), "nothing is written without a yes");
            let (asked, outcome, now) = changed(name, &all_set(), &after, Ok(()));
            assert_eq!(asked, [says]);
            assert_eq!(outcome, Ok(after.clone()));
            assert_eq!(now, after);
        }
        // One limit lower and the others wider: only what gets wider is in the one question.
        let after = WorkLimits {
            max_turns: Some(10_000),
            max_minutes: Some(1),
            max_budget_usd: None,
            keep_days: 90,
        };
        let (asked, _, now) = changed("raise-mixed", &all_set(), &after, Err("refused"));
        assert_eq!(
            asked,
            ["每件工作的上限調高：最多回合從 40 回合改成 10000 回合。\n\n每件工作的上限改成不限：最多花費（原本 2.5 美元）。"]
        );
        assert_eq!(now, all_set());
    }

    #[test]
    fn changes_that_widen_nothing_are_saved_without_a_question() {
        let tighter = WorkLimits {
            max_turns: Some(39),
            max_minutes: Some(1),
            max_budget_usd: Some(0.5),
            keep_days: 365,
        };
        for (before, after) in [
            (WorkLimits::default(), all_set()),
            (all_set(), tighter),
            (all_set(), all_set()),
        ] {
            let (asked, outcome, now) = changed("no-question", &before, &after, Err("refused"));
            assert!(asked.is_empty(), "{asked:?}");
            assert_eq!(outcome, Ok(after.clone()));
            assert_eq!(now, after);
        }
        let bad = WorkLimits {
            keep_days: 0,
            ..WorkLimits::default()
        };
        let (asked, outcome, _) = changed("no-question-invalid", &all_set(), &bad, Ok(()));
        assert!(asked.is_empty(), "out of range is not worth a question");
        assert_eq!(outcome, Err("invalid"));
    }

    #[test]
    fn a_second_change_is_refused_while_the_person_is_asked() {
        let dir = folder("one-at-a-time");
        let path = dir.join("work-limits.json");
        all_set().save(&path).unwrap();
        let changing = Mutex::new(());
        let outcome = WorkLimits::default().change(&path, &changing, |_| {
            let second = WorkLimits {
                max_turns: Some(1),
                ..all_set()
            };
            assert_eq!(second.change(&path, &changing, |_| Ok(())), Err("refused"));
            Ok(())
        });
        assert_eq!(outcome, Ok(WorkLimits::default()));
        // Afterwards saving works again.
        assert_eq!(
            all_set().change(&path, &changing, |_| Err("refused")),
            Ok(all_set())
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_broken_file_means_no_limits() {
        let dir = folder("broken");
        let path = dir.join("work-limits.json");
        std::fs::create_dir_all(&dir).unwrap();
        for text in [
            "not json",
            "{\"max_turns\": 5, \"unknown\": 1}",
            "{\"max_turns\": 0}",
            "{\"keep_days\": -1}",
        ] {
            std::fs::write(&path, text).unwrap();
            assert_eq!(WorkLimits::load(&path), WorkLimits::default(), "{text}");
        }
        std::fs::write(&path, "{\"max_turns\": 5}").unwrap();
        assert_eq!(WorkLimits::load(&path).max_turns, Some(5));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_bridge_is_started_with_the_limits_file() {
        let bridge = include_str!("bridge.rs");
        assert!(
            bridge.contains("[\"--limits-file\".into(), crate::work_limits_path().into()]"),
            "bridge.rs must start the Bridge with --limits-file <work-limits.json>"
        );
    }
}
