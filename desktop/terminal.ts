export const terminals = ["Terminal", "Rex", "Ghostty", "iTerm", "Kitty", "WezTerm", "Alacritty"];

export function configuredTerminal() {
  return localStorage.getItem("terminal") ?? "";
}

export function setTerminal(value: string) {
  localStorage.setItem("terminal", value);
}
