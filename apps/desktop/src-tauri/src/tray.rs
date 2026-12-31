use crate::bridge::{BridgeStatus, Phase};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{TrayIcon, TrayIconBuilder},
    AppHandle, Wry,
};

pub const OPEN: &str = "tray-open";
pub const AWAKE: &str = "tray-keep-awake";
pub const QUIT: &str = "tray-quit";

pub fn status_text(status: BridgeStatus) -> String {
    if status.work_may_run {
        return "電腦連線：本機工作可能沒停，請重新開機".to_string();
    }
    match status.phase {
        Phase::NotPaired => "電腦連線：尚未配對".to_string(),
        Phase::KeychainUnreadable => "電腦連線：讀不到鑰匙圈，請先解鎖".to_string(),
        Phase::TokenDamaged => "電腦連線：配對權杖壞了，請清除後重新配對".to_string(),
        Phase::NoNode => "電腦連線：找不到 Node 22，請先安裝".to_string(),
        Phase::Starting | Phase::Restarting => "電腦連線：連線中…".to_string(),
        Phase::Stopped => "電腦連線：已停止".to_string(),
        Phase::MemberLeft => "電腦連線：你已離開這個工作區，本機工作資料已刪除".to_string(),
        Phase::MemberLeftDataKept => {
            "電腦連線：你已離開這個工作區，有本機工作資料沒刪掉，下次開啟 App 會再試".to_string()
        }
        Phase::Running if status.running == 0 => "電腦連線：在線，沒有進行中的工作".to_string(),
        Phase::Running => format!("電腦連線：在線，{} 件工作進行中", status.running),
    }
}

/// The menu bar template at 2x (44 px, a 22 pt square canvas), from the brand SVG. Only its alpha is used by macOS.
const MENUBAR_TEMPLATE: &[u8] = include_bytes!("../icons/menubarTemplate@2x.png");

pub fn menubar_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(MENUBAR_TEMPLATE)
}

pub struct Tray {
    pub icon: TrayIcon,
    pub status: MenuItem<Wry>,
    pub awake: CheckMenuItem<Wry>,
}

pub fn build(app: &AppHandle, keep_awake: bool, status: BridgeStatus) -> tauri::Result<Tray> {
    let open = MenuItem::with_id(app, OPEN, "開啟 Brain Ripple", true, None::<&str>)?;
    let state = MenuItem::with_id(app, "tray-status", status_text(status), false, None::<&str>)?;
    let awake = CheckMenuItem::with_id(app, AWAKE, "保持喚醒", true, keep_awake, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, "結束 Brain Ripple", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &state,
            &PredefinedMenuItem::separator(app)?,
            &awake,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let builder = TrayIconBuilder::with_id("brain-ripple")
        .tooltip("Brain Ripple")
        .menu(&menu)
        .show_menu_on_left_click(true)
        // Tauri 2.13: icon_templated replaces the deprecated icon(..) + icon_as_template(true).
        .icon_templated(menubar_icon()?);
    Ok(Tray {
        icon: builder.build(app)?,
        status: state,
        awake,
    })
}

#[cfg(test)]
mod tests {
    use super::{menubar_icon, status_text};
    use crate::bridge::{BridgeStatus, Phase};

    #[test]
    fn menu_bar_icon_is_a_black_template_at_2x() {
        let icon = menubar_icon().expect("the bundled PNG decodes");
        assert_eq!(
            (icon.width(), icon.height()),
            (44, 44),
            "22 pt square canvas at 2x"
        );
        let (pixels, rest) = icon.rgba().as_chunks::<4>();
        assert!(rest.is_empty());
        assert!(pixels.iter().any(|p| p[3] > 0), "something is drawn");
        assert!(
            pixels.iter().any(|p| p[3] == 0),
            "the background is transparent"
        );
        // A template is black plus transparency; any colour (the app icon, lime green) would be wrong.
        assert!(
            pixels.iter().all(|p| p[3] == 0 || p[..3] == [0, 0, 0]),
            "only black pixels"
        );
    }

    #[test]
    fn says_in_every_phase_that_local_work_may_still_run() {
        for phase in [
            Phase::NotPaired,
            Phase::Starting,
            Phase::Running,
            Phase::Restarting,
            Phase::Stopped,
        ] {
            let status = BridgeStatus {
                phase,
                running: 0,
                keys_left: false,
                work_may_run: true,
            };
            assert_eq!(
                status_text(status),
                "電腦連線：本機工作可能沒停，請重新開機",
                "{phase:?}"
            );
        }
    }

    #[test]
    fn says_what_the_bridge_is_doing() {
        let at = |phase, running| {
            status_text(BridgeStatus {
                phase,
                running,
                keys_left: false,
                work_may_run: false,
            })
        };
        assert_eq!(at(Phase::Running, 2), "電腦連線：在線，2 件工作進行中");
        assert_eq!(at(Phase::Running, 0), "電腦連線：在線，沒有進行中的工作");
        assert_eq!(at(Phase::NotPaired, 0), "電腦連線：尚未配對");
        assert_eq!(
            at(Phase::KeychainUnreadable, 0),
            "電腦連線：讀不到鑰匙圈，請先解鎖"
        );
        assert_eq!(
            at(Phase::TokenDamaged, 0),
            "電腦連線：配對權杖壞了，請清除後重新配對"
        );
        assert_eq!(at(Phase::NoNode, 0), "電腦連線：找不到 Node 22，請先安裝");
        assert_eq!(
            at(Phase::MemberLeft, 0),
            "電腦連線：你已離開這個工作區，本機工作資料已刪除"
        );
        assert_eq!(
            at(Phase::MemberLeftDataKept, 0),
            "電腦連線：你已離開這個工作區，有本機工作資料沒刪掉，下次開啟 App 會再試"
        );
    }
}
