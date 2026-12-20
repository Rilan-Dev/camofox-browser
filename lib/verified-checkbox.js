// Fail-closed checkbox actionability: never force a click or write DOM state.
function rejected(code, message) {
  return Object.assign(new Error(message), { code, statusCode: 422 });
}
export function resolveCheckboxRef(page, info) {
  if (!info || !['checkbox', 'radio'].includes(info.role)) {
    throw rejected('stale_refs', 'Use a fresh checkbox or radio snapshot ref.');
  }
  let scope = page;
  if (info.frameName || info.frameUrl) {
    const matches = page.frames().filter(frame =>
      (!info.frameName || frame.name() === info.frameName) &&
      (!info.frameUrl || frame.url() === info.frameUrl));
    if (matches.length !== 1) throw rejected('stale_refs', 'Snapshot frame is missing or ambiguous. Take a fresh snapshot.');
    scope = matches[0];
  }
  return scope.getByRole(info.role, { name: info.name ?? '', exact: true });
}
async function readState(handle) {
  return handle.evaluate(el => {
    if (!el.isConnected) return null;
    const native = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type);
    const role = el.getAttribute('role');
    if (native) return { type: el.type, checked: el.checked, mixed: el.type === 'checkbox' && el.indeterminate, native: true };
    if (role === 'checkbox' || role === 'radio') {
      const value = el.getAttribute('aria-checked');
      return { type: role, checked: value === 'true' ? true : value === 'false' ? false : null, mixed: value === 'mixed', native: false };
    }
    return null;
  });
}
export async function setVerifiedChecked(locator, checked) {
  const count = await locator.count();
  if (count > 1) throw rejected('ambiguous_selector', 'Multiple elements match. Use a unique selector or fresh snapshot.');
  if (count !== 1) throw rejected('stale_refs', 'Checkbox target is missing. Take a fresh snapshot.');
  // Pin the exact element for the entire operation; never re-resolve a stale ref.
  const handle = await locator.elementHandle({ timeout: 1500 });
  if (!handle) throw rejected('stale_refs', 'Checkbox target disappeared.');
  try {
    if (!await handle.isVisible()) throw rejected('element_hidden', 'Checkbox target is hidden.');
    if (!await handle.isEnabled()) throw rejected('element_disabled', 'Checkbox target is disabled.');
    const before = await readState(handle).catch(() => null);
    if (!before) throw rejected('wrong_control_type', 'Target is not a checkbox or radio.');
    if (before.checked === null && !before.mixed) throw rejected('checkbox_state_unavailable', 'Checkbox state could not be read.');
    if (before.checked !== checked || before.mixed) {
      if (before.type === 'radio' && !checked) throw rejected('element_not_actionable', 'Select another radio to change the group selection.');
      try {
        if (before.native) {
          if (checked) await handle.check({ timeout: 5000 });
          else await handle.uncheck({ timeout: 5000 });
        } else {
          await handle.click({ timeout: 5000 });
        }
      } catch {
        throw rejected('element_not_actionable', 'Checkbox action failed or was blocked; inspect a fresh snapshot before retrying.');
      }
    }
    const after = await readState(handle).catch(() => null);
    if (!after || after.type !== before.type || after.mixed || after.checked !== checked) {
      throw rejected('checkbox_state_unverified', 'Requested checkbox state was not verified.');
    }
    return { checked: after.checked, type: after.type };
  } finally {
    await handle.dispose().catch(() => {});
  }
}
