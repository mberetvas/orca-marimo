import { assert, test } from 'orca/testing'
import { ownServerUrl, redirectHtml } from './open-redirect'

test('ownServerUrl accepts http on localhost or 127.0.0.1 at the chosen port only', () => {
  const ok = 'http://localhost:2718?access_token=t'
  assert.equal(ownServerUrl(ok, 2718), ok)
  assert.equal(ownServerUrl('http://127.0.0.1:2718/?access_token=t', 2718), 'http://127.0.0.1:2718/?access_token=t')
  assert.equal(ownServerUrl(ok, 2719), null)
  assert.equal(ownServerUrl('http://evil.example:2718?access_token=t', 2718), null)
  assert.equal(ownServerUrl('http://localhost.evil.example:2718', 2718), null)
  assert.equal(ownServerUrl('https://localhost:2718', 2718), null)
  assert.equal(ownServerUrl('file:///etc/passwd', 2718), null)
  assert.equal(ownServerUrl('not a url', 2718), null)
  assert.equal(ownServerUrl('http://localhost?access_token=t', 80), null, 'a missing port is not the chosen port')
})

test('redirectHtml holds the URL in a meta refresh and location.replace, escaped', () => {
  const html = redirectHtml('http://localhost:2718?access_token=a&b="</script>')
  assert.ok(html.includes('<meta http-equiv="refresh" content="0;url=http://localhost:2718?access_token=a&amp;b=&quot;&lt;/script&gt;">'))
  assert.ok(html.includes('location.replace("http://localhost:2718?access_token=a&b=\\"\\u003c/script>")'))
  assert.equal(html.split('</script>').length, 2, 'the URL cannot close the script tag')
})
