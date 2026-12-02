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
        UIA_ComboBoxControlTypeId, UIA_EditControlTypeId, UIA_GroupControlTypeId,
        UIA_HyperlinkControlTypeId, UIA_ListItemControlTypeId, UIA_MenuBarControlTypeId,
        UIA_MenuControlTypeId, UIA_MenuItemControlTypeId, UIA_PaneControlTypeId,
        UIA_RadioButtonControlTypeId, UIA_ScrollBarControlTypeId, UIA_SliderControlTypeId,
        UIA_SpinnerControlTypeId, UIA_SplitButtonControlTypeId, UIA_TabItemControlTypeId,
        UIA_TreeItemControlTypeId, UIA_WindowControlTypeId,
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

pub(crate) fn read(hwnd: usize, marker: &str) -> Result<Snapshot> {
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
    let _apartment = Apartment;
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)? };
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
    use windows::{Win32::Foundation::E_POINTER, core::Error};

    #[test]
    fn identifies_number_inputs_as_spinbuttons() {
        assert_eq!(role(UIA_SpinnerControlTypeId), Some("spinbutton"));
    }

    #[test]
    fn only_a_successful_null_tree_neighbor_ends_a_branch() {
        assert!(matches!(optional_element(Err(Error::empty())), Ok(None)));
        assert!(optional_element(Err(E_POINTER.into())).is_err());
    }
}
