export function pilotUserIds(value = '') {
  return new Set(String(value).split(',').map(item => item.trim()).filter(Boolean))
}

export function isGroupPilot(user, ids) {
  return Boolean(user && !user.disabled && (user.isAdmin || ids.has(user.id)))
}
