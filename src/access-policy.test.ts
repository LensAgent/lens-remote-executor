import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loopbackPeer } from './access-policy.ts'

/**
 * The rule that decides whether a caller reaches this machine's filesystem and shell without anyone agreeing.
 *
 * The Executor refuses to listen outside loopback without TLS, so the remote branch cannot be reached by starting
 * a plain server -- which is precisely why it is tested here rather than through one.
 */
describe('loopbackPeer', () => {
  it('accepts the forms grpc-js reports for a local peer', () => {
    for (const peer of ['ipv4:127.0.0.1:54321', 'ipv6:[::1]:54321', '127.0.0.1:443', '[::1]:443', 'ipv4:127.1.2.3:9', '::1:54321', '::ffff:127.0.0.1:54321']) {
      assert.equal(loopbackPeer(peer), true, peer)
    }
  })

  it('accepts an IPv4 peer a dual-stack listener reports in mapped form', () => {
    assert.equal(loopbackPeer('ipv6:[::ffff:127.0.0.1]:54321'), true)
  })

  it('refuses an address on another machine', () => {
    for (const peer of ['ipv4:10.79.192.38:50051', 'ipv4:192.168.1.5:50051', 'ipv6:[fe80::1]:50051', 'ipv4:8.8.8.8:53']) {
      assert.equal(loopbackPeer(peer), false, peer)
    }
  })

  it('refuses an address that merely looks local', () => {
    // Neither of these is loopback, and both are the kind of thing a careless prefix match would accept.
    assert.equal(loopbackPeer('ipv4:127.0.0.1.example.com:80'), false)
    assert.equal(loopbackPeer('ipv4:10.127.0.1:80'), false)
  })

  it('refuses a peer it cannot read as an address', () => {
    for (const peer of ['unix:/tmp/executor.sock', '', 'somewhere', 'pipe:\\\\.\\pipe\\x']) {
      assert.equal(loopbackPeer(peer), false, JSON.stringify(peer))
    }
  })

  it('refuses malformed brackets, missing ports and invalid IPv4 octets', () => {
    for (const peer of [
      'ipv6:[::1]evil:80',
      'ipv4:[::1]:80',
      'ipv4:0127.0.0.1:80',
      'ipv4:127.0.0.1',
      'ipv4:127.0.0.256:80'
    ]) {
      assert.equal(loopbackPeer(peer), false, peer)
    }
  })
})
