use crate::CaptureError;
use serde::Serialize;
use windows::Win32::{
    Foundation::{HWND, RECT, S_OK},
    System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize,
    },
    UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTreeWalker,
        UIA_ButtonControlTypeId, UIA_CONTROLTYPE_ID, UIA_CheckBoxControlTypeId,
        UIA_ComboBoxControlTypeId, UIA_E_ELEMENTNOTAVAILABLE, UIA_EditControlTypeId,
        UIA_GroupControlTypeId, UIA_HyperlinkControlTypeId, UIA_ListItemControlTypeId,
        UIA_MenuBarControlTypeId, UIA_MenuControlTypeId, UIA_MenuItemControlTypeId,
        UIA_PaneControlTypeId, UIA_RadioButtonControlTypeId, UIA_ScrollBarControlTypeId,
        UIA_SliderControlTypeId, UIA_SpinnerControlTypeId, UIA_SplitButtonControlTypeId,
        UIA_TabItemControlTypeId, UIA_TreeItemControlTypeId, UIA_WindowControlTypeId,
    },
};
use windows::core::Result;

const MAX_ELEMENTS: usize = 200;
const MAX_VISITS: usize = 4_000;
const MAX_DEPTH: usize = 48;

#[derive(Serialize)]
pub(crate) struct Snapshot {
    elements: Vec<Element>,
    truncated: bool,
}

#[derive(Serialize)]
struct Element {
    name: String,
    role: &'static str,
    enabled: bool,
    focused: bool,
    #[serde(rename = "paletteCloseBounds", skip_serializing_if = "Option::is_none")]
    palette_close_bounds: Option<PixelBounds>,
}

#[derive(Serialize)]
struct PixelBounds {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl From<RECT> for PixelBounds {
    fn from(rect: RECT) -> Self {
        Self {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        }
    }
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub(crate) fn read(
    hwnd: usize,
    marker: &str,
    verify_owner: impl FnOnce() -> std::result::Result<(), CaptureError>,
) -> std::result::Result<Snapshot, CaptureError> {
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
    let _apartment = Apartment;
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)? };
    read_with_retry(|| read_snapshot(&automation, hwnd, marker), verify_owner)
}

fn read_with_retry<T>(
    mut read_snapshot: impl FnMut() -> Result<T>,
    verify_owner: impl FnOnce() -> std::result::Result<(), CaptureError>,
) -> std::result::Result<T, CaptureError> {
    match read_snapshot() {
        Err(error) if error.code().0 as u32 == UIA_E_ELEMENTNOTAVAILABLE => {
            verify_owner()?;
            Ok(read_snapshot()?)
        }
        result => Ok(result?),
    }
}

fn read_snapshot(automation: &IUIAutomation, hwnd: usize, marker: &str) -> Result<Snapshot> {
    let root = unsafe { automation.ElementFromHandle(HWND(hwnd as *mut _))? };
    let walker = unsafe { automation.ControlViewWalker()? };
    let mut search = Search {
        walker,
        snapshot: Snapshot {
            elements: Vec::new(),
            truncated: false,
        },
        visits: 0,
        marker,
    };
    search.children(&root, 0)?;
    Ok(search.snapshot)
}

struct Search<'a> {
    walker: IUIAutomationTreeWalker,
    snapshot: Snapshot,
    visits: usize,
    marker: &'a str,
}

impl Search<'_> {
    fn children(&mut self, parent: &IUIAutomationElement, depth: usize) -> Result<()> {
        let mut child = optional_element(unsafe { self.walker.GetFirstChildElement(parent) })?;
        while let Some(element) = child {
            if self.visits >= MAX_VISITS || self.snapshot.elements.len() >= MAX_ELEMENTS {
                self.snapshot.truncated = true;
                break;
            }
            self.visits += 1;
            if let Some(control) = describe(&element, self.marker)? {
                self.snapshot.elements.push(control);
            }
            if depth < MAX_DEPTH {
                self.children(&element, depth + 1)?;
            } else {
                self.snapshot.truncated = true;
            }
            child = optional_element(unsafe { self.walker.GetNextSiblingElement(&element) })?;
        }
        Ok(())
    }
}

fn optional_element(result: Result<IUIAutomationElement>) -> Result<Option<IUIAutomationElement>> {
    match result {
        Ok(element) => Ok(Some(element)),
        // The bindings represent a successful null tree neighbor as an empty error with S_OK.
        Err(error) if error.code() == S_OK => Ok(None),
        Err(error) => Err(error),
    }
}

fn describe(element: &IUIAutomationElement, marker: &str) -> Result<Option<Element>> {
    let kind = unsafe { element.CurrentControlType()? };
    let Some(role) = role(kind) else {
        return Ok(None);
    };
    if unsafe { element.CurrentIsOffscreen()?.as_bool() || element.CurrentIsPassword()?.as_bool() }
    {
        return Ok(None);
    }
    let name = unsafe { element.CurrentName()? }
        .to_string()
        .chars()
        .take(160)
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    if name.is_empty() && matches!(role, "group" | "window") {
        return Ok(None);
    }
    Ok(Some(Element {
        name,
        role,
        enabled: unsafe { element.CurrentIsEnabled()?.as_bool() },
        focused: unsafe { element.CurrentHasKeyboardFocus()?.as_bool() },
        palette_close_bounds: if role == "button"
            && unsafe { element.CurrentAutomationId()? }.to_string() == marker
        {
            Some(unsafe { element.CurrentBoundingRectangle()? }.into())
        } else {
            None
        },
    }))
}

#[allow(non_upper_case_globals)]
fn role(kind: UIA_CONTROLTYPE_ID) -> Option<&'static str> {
    Some(match kind {
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => "button",
        UIA_CheckBoxControlTypeId => "checkbox",
        UIA_ComboBoxControlTypeId => "combobox",
        UIA_EditControlTypeId => "edit",
        UIA_GroupControlTypeId | UIA_PaneControlTypeId => "group",
        UIA_HyperlinkControlTypeId => "link",
        UIA_ListItemControlTypeId => "listitem",
        UIA_MenuControlTypeId | UIA_MenuBarControlTypeId => "menu",
        UIA_MenuItemControlTypeId => "menuitem",
        UIA_RadioButtonControlTypeId => "radio",
        UIA_ScrollBarControlTypeId => "scrollbar",
        UIA_SliderControlTypeId => "slider",
        UIA_SpinnerControlTypeId => "spinbutton",
        UIA_TabItemControlTypeId => "tab",
        UIA_TreeItemControlTypeId => "treeitem",
        UIA_WindowControlTypeId => "window",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, io, sync::mpsc, thread};
    use windows::{
        Win32::{
            Foundation::E_POINTER,
            System::Threading::GetCurrentThreadId,
            UI::WindowsAndMessaging::{
                CreateWindowExW, DispatchMessageW, GetMessageW, IsWindow, MSG, PostThreadMessageW,
                SendMessageW, WINDOW_EX_STYLE, WM_CLOSE, WM_QUIT, WS_CHILD, WS_POPUP, WS_VISIBLE,
            },
        },
        core::{Error, HRESULT, HSTRING, w},
    };

    struct TestWindow {
        root: usize,
        controls: Vec<usize>,
        thread_id: u32,
        pump: Option<thread::JoinHandle<()>>,
    }

    impl TestWindow {
        fn open(names: &'static [&'static str]) -> Self {
            let (sender, receiver) = mpsc::channel();
            let pump = thread::spawn(move || unsafe {
                let root = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("STATIC"),
                    w!("t3 elements test"),
                    WS_POPUP | WS_VISIBLE,
                    0,
                    0,
                    320,
                    40 * names.len() as i32,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap();
                let controls = names
                    .iter()
                    .zip(0..)
                    .map(|(name, index)| {
                        CreateWindowExW(
                            WINDOW_EX_STYLE(0),
                            w!("BUTTON"),
                            &HSTRING::from(*name),
                            WS_CHILD | WS_VISIBLE,
                            0,
                            40 * index,
                            320,
                            40,
                            Some(root),
                            None,
                            None,
                            None,
                        )
                        .unwrap()
                        .0 as usize
                    })
                    .collect();
                sender
                    .send((root.0 as usize, controls, GetCurrentThreadId()))
                    .unwrap();
                let mut message = MSG::default();
                while GetMessageW(&mut message, None, 0, 0).as_bool() {
                    DispatchMessageW(&message);
                }
            });
            let (root, controls, thread_id) = receiver.recv().unwrap();
            Self {
                root,
                controls,
                thread_id,
                pump: Some(pump),
            }
        }

        // Runs DestroyWindow on the owning thread and returns after it finishes.
        fn destroy(&self, hwnd: usize) {
            let hwnd = HWND(hwnd as *mut _);
            unsafe {
                SendMessageW(hwnd, WM_CLOSE, None, None);
                assert!(!IsWindow(Some(hwnd)).as_bool());
            }
        }
    }

    impl Drop for TestWindow {
        fn drop(&mut self) {
            self.destroy(self.root);
            unsafe {
                PostThreadMessageW(
                    self.thread_id,
                    WM_QUIT,
                    Default::default(),
                    Default::default(),
                )
            }
            .unwrap();
            self.pump.take().unwrap().join().unwrap();
        }
    }

    #[test]
    fn identifies_number_inputs_as_spinbuttons() {
        assert_eq!(role(UIA_SpinnerControlTypeId), Some("spinbutton"));
    }

    #[test]
    fn only_a_successful_null_tree_neighbor_ends_a_branch() {
        assert!(matches!(optional_element(Err(Error::empty())), Ok(None)));
        assert!(optional_element(Err(E_POINTER.into())).is_err());
    }

    #[test]
    fn returns_the_remaining_controls_after_one_is_destroyed_during_observation() {
        let window = TestWindow::open(&["Open menu item", "New thread", "Settings"]);
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }.unwrap();
        let _apartment = Apartment;
        let automation: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.unwrap();
        let marker = "test-window-input";
        let attempts = Cell::new(0);
        let snapshot = read_with_retry(
            || {
                attempts.set(attempts.get() + 1);
                if attempts.get() == 1 {
                    let menu_item = unsafe {
                        automation.ElementFromHandle(HWND(window.controls[0] as *mut _))?
                    };
                    window.destroy(window.controls[0]);
                    describe(&menu_item, marker)?;
                }
                read_snapshot(&automation, window.root, marker)
            },
            || Ok(()),
        )
        .unwrap();
        let names = snapshot
            .elements
            .iter()
            .map(|element| element.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(attempts.get(), 2);
        assert_eq!(names, ["New thread", "Settings"]);
    }

    #[test]
    fn does_not_retry_other_errors_or_follow_a_replaced_window() {
        for (first_error, owner_changed, expected_attempts) in [
            (E_POINTER, false, 1),
            (HRESULT(UIA_E_ELEMENTNOTAVAILABLE as i32), true, 1),
            (HRESULT(UIA_E_ELEMENTNOTAVAILABLE as i32), false, 2),
        ] {
            let attempts = Cell::new(0);
            let result = read_with_retry(
                || {
                    attempts.set(attempts.get() + 1);
                    Err::<(), _>(first_error.into())
                },
                || {
                    if owner_changed {
                        return Err(io::Error::other("window changed owner").into());
                    }
                    Ok(())
                },
            );
            assert!(result.is_err());
            assert_eq!(attempts.get(), expected_attempts);
        }
    }
}
