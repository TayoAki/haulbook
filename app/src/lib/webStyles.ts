// Web only: browser surfaces in the app's palette instead of browser defaults. Keyboard focus shows a visible ring
// (office billers work by keyboard); mouse and touch don't (focus-visible). Added once, when the app loads.
import { Platform } from 'react-native';
import { colors } from '../theme';

if (Platform.OS === 'web' && typeof document !== 'undefined' && !document.getElementById('hb-web-styles')) {
  const el = document.createElement('style');
  el.id = 'hb-web-styles';
  el.textContent = `
    ::selection { background: ${colors.accentSoft}; color: ${colors.ink}; }
    [tabindex]:focus-visible, a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, [role="button"]:focus-visible {
      outline: 2px solid ${colors.accent}; outline-offset: 2px; border-radius: 8px;
    }
    input:focus:not(:focus-visible), textarea:focus:not(:focus-visible) { outline: none; }
    html, body { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; text-rendering: optimizeLegibility; }
    * { scrollbar-color: ${colors.line} transparent; }
  `;
  document.head.appendChild(el);
}
