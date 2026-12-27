export function runtimeName(id) {
  return { kubernetes: 'Kubernetes', podman: 'Podman' }[id] || id
}

// Older servers do not advertise constraints. Keep their existing controls.
export function runtimeAllows(config, feature) {
  return config.capabilities?.[feature] !== false
}
