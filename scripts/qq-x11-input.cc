#include <X11/XKBlib.h>
#include <X11/Xlib.h>
#include <X11/keysym.h>
#include <unistd.h>

#include <algorithm>
#include <cstdlib>
#include <iostream>
#include <iterator>
#include <sstream>
#include <string>
#include <vector>

extern "C" {
Bool XTestFakeMotionEvent(Display* display, int screen, int x, int y, unsigned long delay);
Bool XTestFakeButtonEvent(Display* display, unsigned int button, Bool pressed, unsigned long delay);
Bool XTestFakeKeyEvent(Display* display, unsigned int keycode, Bool pressed, unsigned long delay);
}

namespace {

int fail(const std::string& message) {
  std::cerr << "Error: " << message << '\n';
  return 1;
}

bool press_key(Display* display, KeyCode key, const std::vector<KeyCode>& modifiers) {
  if (key == 0) return false;
  for (const KeyCode modifier : modifiers) {
    if (modifier == 0 || !XTestFakeKeyEvent(display, modifier, True, CurrentTime)) return false;
  }
  if (!XTestFakeKeyEvent(display, key, True, CurrentTime) ||
      !XTestFakeKeyEvent(display, key, False, CurrentTime)) {
    return false;
  }
  for (auto modifier = modifiers.rbegin(); modifier != modifiers.rend(); ++modifier) {
    if (!XTestFakeKeyEvent(display, *modifier, False, CurrentTime)) return false;
  }
  XSync(display, False);
  return true;
}

int pointer_action(Display* display, const std::string& action, const char* x_arg,
                   const char* y_arg) {
  char* end_x = nullptr;
  char* end_y = nullptr;
  const long x = std::strtol(x_arg, &end_x, 10);
  const long y = std::strtol(y_arg, &end_y, 10);
  const int screen = DefaultScreen(display);
  if (*x_arg == '\0' || *y_arg == '\0' || *end_x != '\0' || *end_y != '\0' ||
      x < 0 || y < 0 || x >= DisplayWidth(display, screen) ||
      y >= DisplayHeight(display, screen)) {
    return fail("coordinates are outside the display");
  }
  if (!XTestFakeMotionEvent(display, screen, static_cast<int>(x), static_cast<int>(y), CurrentTime)) {
    return fail("could not move the pointer");
  }
  XSync(display, False);
  if (action == "click") {
    if (!XTestFakeButtonEvent(display, 1, True, CurrentTime)) return fail("mouse press failed");
    XSync(display, False);
    usleep(30000);
    if (!XTestFakeButtonEvent(display, 1, False, CurrentTime)) return fail("mouse release failed");
    XSync(display, False);
  }
  return 0;
}

int key_action(Display* display, const std::string& expression) {
  std::istringstream input(expression);
  std::vector<std::string> parts;
  for (std::string part; std::getline(input, part, '+');) parts.push_back(part);
  if (parts.empty() || parts.back().empty()) return fail("invalid key expression");

  std::vector<KeyCode> modifiers;
  for (std::size_t i = 0; i + 1 < parts.size(); ++i) {
    KeySym symbol = NoSymbol;
    if (parts[i] == "Ctrl" || parts[i] == "Control") symbol = XK_Control_L;
    if (parts[i] == "Shift") symbol = XK_Shift_L;
    if (parts[i] == "Alt") symbol = XK_Alt_L;
    if (parts[i] == "Super") symbol = XK_Super_L;
    if (symbol == NoSymbol) return fail("unknown key modifier: " + parts[i]);
    modifiers.push_back(XKeysymToKeycode(display, symbol));
  }
  const KeySym symbol = XStringToKeysym(parts.back().c_str());
  if (symbol == NoSymbol) return fail("unknown X11 key: " + parts.back());
  const KeyCode key = XKeysymToKeycode(display, symbol);
  if (key != 0 && XkbKeycodeToKeysym(display, key, 0, 1) == symbol &&
      XkbKeycodeToKeysym(display, key, 0, 0) != symbol) {
    const KeyCode shift = XKeysymToKeycode(display, XK_Shift_L);
    if (std::find(modifiers.begin(), modifiers.end(), shift) == modifiers.end()) {
      modifiers.push_back(shift);
    }
  }
  return press_key(display, key, modifiers) ? 0 : fail("could not send key");
}

int type_action(Display* display) {
  const std::string text{std::istreambuf_iterator<char>(std::cin), std::istreambuf_iterator<char>()};
  for (const unsigned char character : text) {
    if ((character < 32 && character != '\n' && character != '\t') || character > 126) {
      return fail("type accepts ASCII only; use eval in the logged-in UI for other text");
    }
  }
  const KeyCode shift = XKeysymToKeycode(display, XK_Shift_L);
  for (const unsigned char character : text) {
    const KeySym symbol = character == '\n' ? XK_Return : character == '\t' ? XK_Tab : character;
    const KeyCode key = XKeysymToKeycode(display, symbol);
    if (key == 0) return fail("character is not mapped on the X11 keyboard");
    const KeySym plain = XkbKeycodeToKeysym(display, key, 0, 0);
    const KeySym shifted = XkbKeycodeToKeysym(display, key, 0, 1);
    if (plain != symbol && shifted != symbol) return fail("character needs an unsupported keyboard level");
    const std::vector<KeyCode> modifiers = plain == symbol ? std::vector<KeyCode>{} : std::vector<KeyCode>{shift};
    if (!press_key(display, key, modifiers)) return fail("could not type character");
    usleep(20000);
  }
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) return fail("expected move, click, key, or type");
  Display* display = XOpenDisplay(nullptr);
  if (display == nullptr) return fail("could not open X11 display");
  const std::string action = argv[1];
  int result = 1;
  if ((action == "move" || action == "click") && argc == 4) {
    result = pointer_action(display, action, argv[2], argv[3]);
  } else if (action == "key" && argc == 3) {
    result = key_action(display, argv[2]);
  } else if (action == "type" && argc == 2) {
    result = type_action(display);
  } else {
    result = fail("invalid action or arguments");
  }
  XCloseDisplay(display);
  return result;
}
