/**
 * Who may be approved without a person deciding.
 *
 * Separated from `main.ts` because `main.ts` starts a server when it is imported, and a rule about who gets
 * access to a machine's filesystem and shell should be checkable without starting one.
 */

/**
 * Whether a gRPC peer is on this machine.
 *
 * The peer string comes from the transport, not from the caller, which is the whole reason a decision may rest
 * on it. Anything that is not an IP peer cannot be shown to be local and is therefore refused.
 */
export function loopbackPeer(peer: string): boolean {
  // grpc-js reports a peer as `ipv4:127.0.0.1:54321`, `ipv6:[::1]:54321` or `unix:<path>`.
  let host: string
  const bracketed = /^(?:ipv6:)?\[([^\]]+)\]:\d+$/u.exec(peer)
  if (bracketed?.[1] !== undefined) {
    host = bracketed[1]
  } else {
    const plain = /^(?:ipv[46]:)?([^[\]]+):\d+$/u.exec(peer)
    if (plain?.[1] === undefined) return false
    host = plain[1]
  }
  // A dual-stack listener reports an IPv4 peer in mapped form.
  const normalized = host.toLowerCase().replace(/^::ffff:/u, '')
  if (normalized === '::1') return true
  const octets = normalized.split('.')
  if (octets.length !== 4) return false
  if (!octets.every((octet) => /^(?:0|[1-9]\d{0,2})$/u.test(octet) && Number(octet) <= 255)) return false
  return octets[0] === '127'
}
