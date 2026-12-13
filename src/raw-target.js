// Only operator configuration chooses the raw origin; tunnel frames cannot override it.
export function rawTarget(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'tcp:' || !url.hostname || !/^\d+$/.test(url.port)
      || Number(url.port) < 1 || Number(url.port) > 65535 || url.username || url.password
      || (url.pathname && url.pathname !== '/') || url.search || url.hash) throw new Error('invalid RAW_UPSTREAM');
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) };
}

// A TCP-capable connector still pins every stream to its operator-configured origin.
export function rawCapabilities(caps, upstream, tcpEnabled = false) {
  if (!upstream || !Array.isArray(caps) || !['stream', 'raw', 'raw_end'].every(cap => caps.includes(cap))) return [];
  return ['raw', 'raw_end', ...(tcpEnabled && caps.includes('tcp') ? ['tcp'] : [])];
}
