import { unixfs } from '@helia/unixfs'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { stop } from '@libp2p/interface'
import { expect } from 'aegir/chai'
import { fixedSize } from 'ipfs-unixfs-importer/chunker'
import all from 'it-all'
import { CID } from 'multiformats/cid'
import Sinon from 'sinon'
import { stubInterface } from 'sinon-ts'
import { VerifiedFetch } from '../src/verified-fetch.ts'
import { createHelia } from './fixtures/create-offline-helia.ts'
import { getAbortablePromise } from './fixtures/get-abortable-promise.ts'
import { makeAbortedRequest } from './fixtures/make-aborted-request.ts'
import type { DNSLink, DNSLinkIPFSResult, DNSLinkIPNSResult } from '@helia/dnslink'
import type { Helia, SessionBlockBroker } from '@helia/interface'
import type { IPNSResolver, IPNSResolveResult } from '@helia/ipns'
import type { StubbedInstance } from 'sinon-ts'

describe('abort-handling', function () {
  // these requests should all reject extremely quickly. if they don't, they're
  // not aborting properly. for the resolver and block broker tests this timeout
  // is the only check that the signal reached the stub: when getAbortablePromise
  // gives up after 5s, errorToResponse still throws the aborted signal's reason,
  // so `rejectedWith('aborted')` passes. keep it well below 5s.
  this.timeout(500)
  const sandbox = Sinon.createSandbox()

  // under coverage (test:chrome) Chromium stalls the main thread for several
  // hundred ms shortly after the test bundle loads. this suite runs first, so
  // without this wait the stall lands in one of its tests or hooks and blows
  // the 500ms timeout. waiting here lets it happen inside a hook that has its
  // own timeout.
  before(async function () {
    this.timeout(10_000)
    await new Promise(resolve => setTimeout(resolve, 500))
  })

  /**
   * dag-pb CID created by running `npx kubo add --cid-version 1 -r dist` in the
   * `verified-fetch` package folder
   */
  const notPublishedCid = CID.parse('bafybeichqiz32cw5c3vdpvh2xtfgl42veqbsr6sw2g6c7ffz6atvh2vise')
  let helia: Helia
  let ipnsResolver: StubbedInstance<IPNSResolver>
  let dnsLink: StubbedInstance<DNSLink>
  let verifiedFetch: VerifiedFetch

  /**
   * Stubbed networking components
   */
  let blockRetriever: StubbedInstance<Required<SessionBlockBroker>>
  let dnsLinkResolver: Sinon.SinonStub<any[], Promise<Array<DNSLinkIPFSResult | DNSLinkIPNSResult>>>
  let peerIdResolver: Sinon.SinonStub<any[], AsyncGenerator<IPNSResolveResult>>

  /**
   * used as promises to pass to makeAbortedRequest that will abort the request as soon as it's resolved.
   */
  let blockBrokerRetrieveCalled: PromiseWithResolvers<void>
  let dnsLinkResolverCalled: PromiseWithResolvers<void>
  let peerIdResolverCalled: PromiseWithResolvers<void>

  beforeEach(async () => {
    peerIdResolver = sandbox.stub()
    dnsLinkResolver = sandbox.stub()
    peerIdResolverCalled = Promise.withResolvers()
    dnsLinkResolverCalled = Promise.withResolvers()
    blockBrokerRetrieveCalled = Promise.withResolvers()

    dnsLinkResolver.withArgs('timeout-5000-example.com', Sinon.match.any).callsFake(async (_domain, options) => {
      dnsLinkResolverCalled.resolve()
      return getAbortablePromise(options.signal)
    })
    // eslint-disable-next-line require-yield
    peerIdResolver.callsFake(async function * (peerId, options) {
      peerIdResolverCalled.resolve()
      await getAbortablePromise(options.signal)
    })
    blockRetriever = stubInterface<Required<SessionBlockBroker>>({
      retrieve: sandbox.stub().callsFake(async (cid, options) => {
        blockBrokerRetrieveCalled.resolve()
        return getAbortablePromise(options.signal)
      }),
      createSession: () => {
        return blockRetriever
      }
    })

    helia = await createHelia({
      blockBrokers: [() => blockRetriever]
    })
    ipnsResolver = stubInterface<IPNSResolver>({
      resolve: peerIdResolver
    })
    dnsLink = stubInterface<DNSLink>({
      resolve: dnsLinkResolver
    })
    verifiedFetch = new VerifiedFetch(helia, {
      ipnsResolver,
      dnsLink
    })
  })

  afterEach(async () => {
    await stop(helia, verifiedFetch, ipnsResolver)
    sandbox.restore()
  })

  it('should abort a request before peerId resolution', async function () {
    const privateKey = await generateKeyPair('Ed25519')

    await expect(makeAbortedRequest(verifiedFetch, [`ipns://${privateKey.publicKey.toString()}`], peerIdResolverCalled.promise)).to.eventually.be.rejectedWith('aborted')
    expect(peerIdResolver.callCount).to.equal(1)
    expect(dnsLinkResolver.callCount).to.equal(0) // not called because signal abort was detected
    expect(blockRetriever.retrieve.callCount).to.equal(0) // not called because we never got the cid
  })

  it('should abort a request before dns resolution', async function () {
    await expect(makeAbortedRequest(verifiedFetch, ['ipns://timeout-5000-example.com'], dnsLinkResolverCalled.promise)).to.eventually.be.rejectedWith('aborted')

    expect(peerIdResolver.callCount).to.equal(0) // not called because peerIdFromString fails
    expect(dnsLinkResolver.callCount).to.equal(1)
    expect(blockRetriever.retrieve.callCount).to.equal(0) // not called because we never got the cid
  })

  it('should abort a request while looking for cid', async function () {
    await expect(makeAbortedRequest(verifiedFetch, [notPublishedCid, {
      headers: {
        accept: 'application/octet-stream'
      }
    }], blockBrokerRetrieveCalled.promise)).to.eventually.be.rejectedWith('aborted')

    expect(peerIdResolver.callCount).to.equal(0) // not called because parseResource never passes the resource to parseUrlString
    expect(dnsLinkResolver.callCount).to.equal(0) // not called because parseResource never passes the resource to parseUrlString
    expect(blockRetriever.retrieve.callCount).to.equal(1)
  })

  it('should abort a request while loading a file root', async function () {
    const fs = unixfs(helia)

    // add a file with a very small chunk size - this is to ensure we end up
    // with a DAG that contains a root and some leaf nodes
    const fileCid = await fs.addBytes(Uint8Array.from([0, 1, 2, 3]), {
      chunker: fixedSize({ chunkSize: 2 })
    })
    const directoryCid = await fs.addDirectory()
    const cid = await fs.cp(fileCid, directoryCid, 'index.html')

    const leaf1 = CID.parse('bafkreifucp2h2e7of7tmqrns5ykbv6a55bmn6twfjgsyw6lqxolgiw6i2i')
    const leaf2 = CID.parse('bafkreihosbapmxbudbk6a4h7iohlb2u5lobrwkrme4h3p32zfv2qichdwm')

    // file root
    await expect(helia.blockstore.has(fileCid))
      .to.eventually.be.true()

    // leaf nodes
    await expect(helia.blockstore.has(leaf1))
      .to.eventually.be.true()
    await expect(helia.blockstore.has(leaf2))
      .to.eventually.be.true()

    const fileRootGot = Promise.withResolvers<void>()
    const blockstoreGetSpy = Sinon.stub(helia.blockstore, 'get')
    blockstoreGetSpy.callsFake(async function * (cid, options) {
      if (cid.equals(fileCid)) {
        fileRootGot.resolve()
      }

      yield * blockstoreGetSpy.wrappedMethod.call(helia.blockstore, cid, options)
    })

    await expect(makeAbortedRequest(verifiedFetch, [cid, {
      session: false
    }], fileRootGot.promise))
      .to.eventually.be.rejectedWith('aborted')

    // not called because parseResource never passes the resource to
    // parseUrlString
    expect(peerIdResolver.callCount).to.equal(0)

    // not called because parseResource never passes the resource to
    // parseUrlString
    expect(dnsLinkResolver.callCount).to.equal(0)

    // not called because the blockstore has the content
    expect(blockRetriever.retrieve.callCount).to.equal(0)

    // the file root was loaded
    expect(blockstoreGetSpy.getCalls().map(call => call.args[0].toString()))
      .to.include(fileCid.toString())

    // the leaf nodes were not loaded because the request was aborted
    // after the root node was loaded
    expect(blockstoreGetSpy.getCalls().map(call => call.args[0].toString()))
      .to.not.include(leaf1.toString())
    expect(blockstoreGetSpy.getCalls().map(call => call.args[0].toString()))
      .to.not.include(leaf2.toString())
  })

  it('should abort a request while loading file data', async function () {
    const fs = unixfs(helia)

    // add a file with a very small chunk size - this is to ensure we end up
    // with a DAG that contains a root and some leaf nodes
    const fileCid = await fs.addBytes(Uint8Array.from([0, 1, 2, 3]), {
      chunker: fixedSize({ chunkSize: 2 })
    })
    const directoryCid = await fs.addDirectory()
    const cid = await fs.cp(fileCid, directoryCid, 'index.html')

    const leaf1 = CID.parse('bafkreifucp2h2e7of7tmqrns5ykbv6a55bmn6twfjgsyw6lqxolgiw6i2i')
    const leaf2 = CID.parse('bafkreihosbapmxbudbk6a4h7iohlb2u5lobrwkrme4h3p32zfv2qichdwm')

    // file root
    await expect(helia.blockstore.has(fileCid))
      .to.eventually.be.true()

    // leaf nodes
    await expect(helia.blockstore.has(leaf1))
      .to.eventually.be.true()
    await expect(helia.blockstore.has(leaf2))
      .to.eventually.be.true()

    const leaf1Got = Promise.withResolvers<void>()
    let leaf2Loaded = false
    const blockstoreGetSpy = Sinon.stub(helia.blockstore, 'get')
    blockstoreGetSpy.callsFake(async function * (cid, options) {
      if (cid.equals(leaf1)) {
        leaf1Got.resolve()
      }

      const b = await all(blockstoreGetSpy.wrappedMethod.call(helia.blockstore, cid, options))

      if (cid.equals(leaf2)) {
        leaf2Loaded = true
      }

      yield * b
    })

    await expect(makeAbortedRequest(verifiedFetch, [cid, {
      session: false
    }], leaf1Got.promise))
      .to.eventually.be.rejectedWith('aborted')

    // not called because parseResource never passes the resource to
    // parseUrlString
    expect(peerIdResolver.callCount).to.equal(0)

    // not called because parseResource never passes the resource to
    // parseUrlString
    expect(dnsLinkResolver.callCount).to.equal(0)

    // not called because the blockstore has the content
    expect(blockRetriever.retrieve.callCount).to.equal(0)

    // the file root was loaded
    expect(blockstoreGetSpy.getCalls().map(call => call.args[0].toString()))
      .to.include(fileCid.toString())

    // the first leaf was loaded
    expect(blockstoreGetSpy.getCalls().map(call => call.args[0].toString()))
      .to.include(leaf1.toString())

    // the signal was aborted before the second leaf was loaded
    expect(leaf2Loaded).to.be.false()
  })
})
