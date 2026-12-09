# Fetch and JSON

A browser-networking console example that streams `/play/data/moons.json` over the browser `fetch` API through `titan.http` and decodes the response into typed Titan records with `titan.json` and `titan.reflect`. The program prints the HTTP status, `content-type`, byte length, and a seven-moon Saturnian catalog table.

## What it showcases

| Area | Highlights |
| --- | --- |
| Streaming HTTP | `http.get`, `ClientResponse:read`, `response.headers:get`, `ClientResponse:close` |
| Host origin lookup | `os.getenv("PLAYGROUND_ORIGIN")` |
| Chunk buffering | `strings.writer`, `StringWriter:write`, `drain`, `close` |
| Typed JSON decoding | `json.decode`, `reflect.NamedType`, `reflect.Type.is_named` |
| Optional properties | `MoonEntry.atmosphere: string?` |

## Code layout

Everything lives in `main.titan`:

- **Schema records (`MoonEntry`, `MoonCatalog`):** `MoonEntry` models each moon's name, radius, orbital period, discovery year, discoverer, and optional `atmosphere: string?`. `MoonCatalog` wraps `system`, `source`, and `moons: {MoonEntry}`.

- **`fetch_body(endpoint: string): (integer, string, string)`:** Streams all response chunks from `http.get(endpoint)` into a `strings.writer()` buffer and returns `(status, content_type, body)`.

- **`main(_args: {string}): integer`:** Resolves `/play/data/moons.json` against `PLAYGROUND_ORIGIN`, checks HTTP `200`, decodes `MoonCatalog`, and prints all seven moons (`Titan` through `Mimas`).

## Key patterns worth reading

- **Same `titan.http` API on native and browser:** `http.get` returns a streaming `http.ClientResponse` on both native sockets and the browser `fetch` bridge. Iterating `for chunk in response:read do buf:write(chunk) end` avoids quadratic string copies and pairs with `defer response:close()` and `defer buf:close()`.

- **Origin-portable static fixtures (`os.getenv`):** Reading `PLAYGROUND_ORIGIN` lets the same code work in the live Playground, local previews, and exported ZIP bundles served from the HTTP origin root (because the URL begins with `/play/`, which ZIP packaging bundles alongside the HTML page).

- **Optional JSON properties (`atmosphere: string?`):** Only Titan and Enceladus carry `"atmosphere"` in `moons.json`. Declaring `atmosphere: string?` maps the other five absent properties cleanly to `nil`, displayed as `moon.atmosphere or "-"`.

## Running and experimenting

Click **Run** in the Playground to fetch `/play/data/moons.json` and print the seven-moon Saturnian catalog in the console pane.

### Things to try

- Filter the printed table in `main` to display only moons with an atmosphere (`if moon.atmosphere ~= nil then ... end`), or compute and print the mean `radius_km` across `catalog.moons`.
- Filter by `moon.discoverer`—for example, listing only the four moons discovered by `"Giovanni Cassini"`.
- Change the URL path in `main` to `/play/data/missing.json` and click **Run** on an HTTP host returning 404 to trigger the `status ~= 200` raise; restore `/play/data/moons.json` before downloading a ZIP (ZIP assembly fetches literal `/play/data/...` paths and errors if one is missing).
