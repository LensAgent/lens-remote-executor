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
  const withoutScheme = peer.replace(/^ipv[46]:/u, '')
  if (withoutScheme === peer && !/^\d|^\[/u.test(peer)) return false
  const closing = withoutScheme.indexOf(']')
  const host = withoutScheme.startsWith('[') && closing > 0
    ? withoutScheme.slice(1, closing)
    : withoutScheme.replace(/:\d+$/u, '')
  // A dual-stack listener reports an IPv4 peer in mapped form.
  const normalized = host.toLowerCase().replace(/^::ffff:/u, '')
  if (normalized === '::1') return true
  // Every octet checked, rather than just the `127.` prefix. grpc-js reports addresses and not names, so a host
  // like `127.0.0.1.example.com` cannot arrive here today -- but this decides who reaches the filesystem and the
  // shell, and a rule that would accept such a string if it ever could is not one to leave in place.
  const octets = normalized.split('.')
  if (octets.length !== 4) return false
  if (!octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)) return false
  return octets[0] === '127'
}

/**
 * Whether an unknown caller may be approved on first contact.
 *
 * Two conditions, and both are needed.
 *
 * The connection must come from this machine. A caller from elsewhere is exactly the case a person should have
 * to agree to, and the Executor refuses to listen outside loopback without TLS, so a remote caller is always a
 * deliberately exposed deployment.
 *
 * The caller must identify itself as a native component. Loopback alone is not enough: a web page can reach
 * 127.0.0.1, and a browser fingerprint is supplied by whatever is on the other end, so approving browsers
 * automatically would let any page that finds the port drive this machine. A local process running as this user
 * could already run the same commands directly, which is why granting it access adds no exposure; a browser is
 * not in that position.
 */
export function qualifiesForAutoApproval(kind: 'native' | 'browser', peer: string): boolean {
  return kind === 'native' && loopbackPeer(peer)
}
