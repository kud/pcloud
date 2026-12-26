import { describe, expect, it, vi, afterEach } from "vitest"
import { PCloudAPI } from "./api.js"

// The share endpoints take three different ids for three similar-sounding
// operations, and all three are numbers — so nothing in the type system can
// catch sending the wrong one. removeShare sent a sharerequestid for months;
// pCloud answered "Please provide 'shareid'." and nothing was ever removed.

const captureParams = () => {
  const seen: URLSearchParams[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      // Query and form body together: what pCloud reads, wherever it travels.
      const params = new URLSearchParams(new URL(url).searchParams)
      if (init?.body instanceof URLSearchParams) {
        for (const [k, v] of init.body) params.append(k, v)
      }
      seen.push(params)
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ result: 0 }),
      } as Response
    }),
  )
  return seen
}

const client = () => {
  const api = new PCloudAPI("https://eapi.pcloud.com")
  api.setAuth("test-token")
  return api
}

afterEach(() => vi.unstubAllGlobals())

describe("share endpoints send the id each one actually takes", () => {
  it("removeShare sends shareid — it ends an accepted share", async () => {
    const seen = captureParams()
    await client().removeShare(225308)
    expect(seen[0]?.get("shareid")).toBe("225308")
    expect(seen[0]?.get("sharerequestid")).toBeNull()
  })

  it("acceptShare sends sharerequestid — a pending request is a different thing", async () => {
    const seen = captureParams()
    await client().acceptShare(4242)
    expect(seen[0]?.get("sharerequestid")).toBe("4242")
    expect(seen[0]?.get("shareid")).toBeNull()
  })

  it("declineShare sends sharerequestid", async () => {
    const seen = captureParams()
    await client().declineShare(4242)
    expect(seen[0]?.get("sharerequestid")).toBe("4242")
  })
})

describe("uploadFile", () => {
  it("sets nopartial, so a failed transfer cannot leave a truncated file", async () => {
    const seen = captureParams()
    await client().uploadFile(10, "notes.md", new Uint8Array([1, 2, 3]))
    expect(seen[0]?.get("nopartial")).toBe("1")
    expect(seen[0]?.get("folderid")).toBe("10")
  })

  it("can be told to allow a partial upload explicitly", async () => {
    const seen = captureParams()
    await client().uploadFile(10, "n.md", new Uint8Array([1]), {
      noPartial: false,
    })
    expect(seen[0]?.get("nopartial")).toBe("0")
  })
})

describe("credentials", () => {
  it("sends the session token as auth", async () => {
    const seen = captureParams()
    await client().userInfo()
    expect(seen[0]?.get("auth")).toBe("test-token")
  })

  // An OAuth token and a session token are different parameters, and sending
  // the wrong name reads to pCloud as no credential at all.
  it("sends an OAuth token as access_token, not auth", async () => {
    const seen = captureParams()
    const api = new PCloudAPI("https://eapi.pcloud.com")
    api.setAccessToken("oauth-token")
    await api.userInfo()
    expect(seen[0]?.get("access_token")).toBe("oauth-token")
    expect(seen[0]?.get("auth")).toBeNull()
  })

  // Trash, revisions, zip links and downloads refuse an access token, so a
  // client upgraded by a login must not keep sending the weaker credential.
  it("prefers the session token when both credentials are set", async () => {
    const seen = captureParams()
    const api = new PCloudAPI("https://eapi.pcloud.com")
    api.setAccessToken("oauth-token")
    api.setAuth("session-token")
    await api.listTrash()
    expect(seen[0]?.get("auth")).toBe("session-token")
    expect(seen[0]?.get("access_token")).toBeNull()
  })
})

// A URL is recorded verbatim by access logs, proxies and pCloud's own error
// pages, so the credential must travel in the request body.
describe("credentials stay out of the URL", () => {
  const captureUrls = () => {
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init })
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ result: 0 }),
        } as Response
      }),
    )
    return calls
  }

  it("sends the session token in a POST body", async () => {
    const calls = captureUrls()
    await client().listFolder("/")
    const { url, init } = calls[0]!
    expect(url).not.toContain("test-token")
    expect(new URL(url).searchParams.get("auth")).toBeNull()
    expect(init?.method).toBe("POST")
    expect((init?.body as URLSearchParams).get("auth")).toBe("test-token")
  })

  it("sends an OAuth token in a POST body", async () => {
    const calls = captureUrls()
    const api = new PCloudAPI("https://eapi.pcloud.com")
    api.setAccessToken("oauth-token")
    await api.userInfo()
    const { url, init } = calls[0]!
    expect(url).not.toContain("oauth-token")
    expect((init?.body as URLSearchParams).get("access_token")).toBe(
      "oauth-token",
    )
  })
})

describe("error handling", () => {
  it("does not echo the credential when a body cannot be parsed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 404,
        text: async () => "<html>404 Not Found</html>",
      })),
    )
    // A 404 page reaching an error message is how a token ends up in a log or
    // a bug report — the URL that produced it carries the auth parameter.
    await expect(client().userInfo()).rejects.toThrow()
    await expect(client().userInfo()).rejects.not.toThrow(/test-token/)
  })
})

describe("uploadFromUrl", () => {
  type Seen = { url: string; method?: string; body: URLSearchParams }

  const stubFetch = (reply: unknown) => {
    const seen: Seen[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push({
          url,
          method: init?.method,
          body: new URLSearchParams(String(init?.body ?? "")),
        })
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(reply),
        } as Response
      }),
    )
    return seen
  }

  const landed = { fileid: 42, name: "a.zip", isfolder: false, size: 2048 }

  it("POSTs downloadfile with the URL, folder, nopartial and credential in the body", async () => {
    const seen = stubFetch({ result: 0, metadata: [landed] })
    await client().uploadFromUrl("https://example.com/a.zip", 7)

    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe("https://eapi.pcloud.com/downloadfile")
    expect(seen[0]!.method).toBe("POST")
    expect(seen[0]!.body.get("url")).toBe("https://example.com/a.zip")
    expect(seen[0]!.body.get("folderid")).toBe("7")
    expect(seen[0]!.body.get("nopartial")).toBe("1")
    expect(seen[0]!.body.get("auth")).toBe("test-token")
  })

  // A credential in the query string is recorded by every log in between.
  it("keeps the credential out of the URL", async () => {
    const seen = stubFetch({ result: 0, metadata: [landed] })
    await client().uploadFromUrl("https://example.com/a.zip", 7)
    expect(seen[0]!.url).not.toContain("test-token")
    expect(new URL(seen[0]!.url).search).toBe("")
  })

  it("sends an OAuth token as access_token in the body", async () => {
    const seen = stubFetch({ result: 0, metadata: [landed] })
    const api = new PCloudAPI("https://eapi.pcloud.com")
    api.setAccessToken("oauth-token")
    await api.uploadFromUrl("https://example.com/a.zip", 7)

    expect(seen[0]!.body.get("access_token")).toBe("oauth-token")
    expect(seen[0]!.body.get("auth")).toBeNull()
    expect(seen[0]!.url).not.toContain("oauth-token")
  })

  it("returns the first entry of the metadata array", async () => {
    stubFetch({
      result: 0,
      metadata: [landed, { ...landed, fileid: 43, name: "b.zip" }],
    })
    await expect(
      client().uploadFromUrl("https://example.com/a.zip", 7),
    ).resolves.toEqual(landed)
  })

  it("accepts metadata as a single object too", async () => {
    stubFetch({ result: 0, metadata: landed })
    const file = await client().uploadFromUrl("https://example.com/a.zip", 7)
    expect(file.fileid).toBe(42)
  })

  it("throws pCloud's error rather than inventing a file", async () => {
    stubFetch({ result: 2009, error: "File not found." })
    await expect(
      client().uploadFromUrl("https://example.com/missing", 7),
    ).rejects.toThrow("File not found.")
  })

  it("names the result code when pCloud gives no message", async () => {
    stubFetch({ result: 5000 })
    await expect(
      client().uploadFromUrl("https://example.com/a.zip", 7),
    ).rejects.toThrow(/5000/)
  })

  it.each([
    ["not a url", /Not a URL/],
    ["file:///etc/passwd", /http and https/],
    ["ftp://example.com/a", /http and https/],
  ])("makes no request for %s", async (url, message) => {
    const seen = stubFetch({ result: 0, metadata: [landed] })
    await expect(client().uploadFromUrl(url, 7)).rejects.toThrow(message)
    expect(seen).toHaveLength(0)
  })
})
