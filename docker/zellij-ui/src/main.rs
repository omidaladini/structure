use std::collections::BTreeMap;
use zellij_tile::prelude::*;

#[derive(Default)]
struct Ui {
    spacer: bool,
    app: String,
    tabs: Vec<TabInfo>,
    hits: Vec<(usize, usize, u32)>,
    rows: usize,
}
register_plugin!(Ui);

impl ZellijPlugin for Ui {
    fn load(&mut self, config: BTreeMap<String, String>) {
        self.spacer = config.get("role").map(String::as_str) == Some("spacer");
        self.app = config.get("app").cloned().unwrap_or_default();
        set_selectable(false);
        if !self.spacer {
            request_permission(&[PermissionType::ReadApplicationState, PermissionType::ChangeApplicationState]);
            subscribe(&[EventType::TabUpdate, EventType::Mouse]);
        }
    }

    fn update(&mut self, event: Event) -> bool {
        match event {
            Event::TabUpdate(tabs) => { self.tabs = tabs; true }
            Event::Mouse(Mouse::LeftClick(row, col)) if row >= 0 && (row as usize) < self.rows => {
                if let Some((_, _, index)) = self.hits.iter().find(|(start, end, _)| col >= *start && col < *end) {
                    switch_tab_to(*index);
                }
                false
            }
            _ => false,
        }
    }

    fn render(&mut self, rows: usize, cols: usize) {
        self.rows = rows;
        self.hits.clear();
        // Spacer plugins never take focus or run background shell processes.
        if self.spacer || rows == 0 || cols == 0 { return; }
        for row in 0..rows {
            print!("\x1b[{};1H\x1b[0m{}", row + 1, " ".repeat(cols));
        }
        let n = self.tabs.len();
        if n == 0 { return; }
        // Reserve equal space for each tab at narrow widths, keeping every tab clickable.
        let gap = if cols >= n * 4 { 1 } else { 0 };
        let max_width = cols.saturating_sub(gap * n) / n;
        let mut x = 0;
        for tab in &self.tabs {
            let name: String = tab.name.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').collect();
            if max_width == 0 { continue; }
            let label = if max_width >= 8 { format!("{}  {}", tab.position + 1, name) } else { format!("{}", tab.position + 1) };
            let label: String = label.chars().take(max_width.saturating_sub(2)).collect();
            let width = (label.len() + 2).min(max_width);
            let available = width.saturating_sub(2);
            let middle = format!("│{}│", label);
            let style = if tab.active { "\x1b[1;38;2;25;18;38;48;2;192;132;252m" } else { "\x1b[38;2;198;181;224;48;2;43;29;62m" };
            for row in 0..rows.min(3) {
                let line = if rows < 3 || row == 1 { middle.clone() }
                    else if row == 0 { format!("╭{}╮", "─".repeat(available)) }
                    else { format!("╰{}╯", "─".repeat(available)) };
                let line: String = line.chars().take(width).collect();
                print!("\x1b[{};{}H{}{}\x1b[0m", row + 1, x + 1, style, line);
            }
            self.hits.push((x, x + width, (tab.position + 1) as u32));
            x += width + gap;
        }
        let brand = format!("STRUCTURE / {}", self.app);
        if cols.saturating_sub(x) >= brand.len() + 2 {
            print!("\x1b[{};{}H\x1b[38;2;192;132;252m{}\x1b[0m", rows.min(2), cols - brand.len(), brand);
        }
    }
}
