# JSON Round-Trip

A console example demonstrating schema-typed JSON serialization and validation with `titan.json` and `titan.reflect`. The program encodes a nested Titan record containing a tagged union and an optional field, decodes it back with exact round-trip parity, and catches a structured `json.Error` on schema-invalid JSON.

## What it showcases

| Area | Highlights |
| --- | --- |
| Typed JSON | `json.encode`, `json.decode` |
| Union tag options | `json.EncodeOption.tag_field`, `json.DecodeOption.tag_field` |
| Schema diagnostics | `json.Error` (`code`, `path`, `message`) |
| Reflection descriptors | `reflect.NamedType`, `reflect.Type.is_named` |
| Language features | `record`, `union`, `case`, `string?`, `catch`, `is` |

## Code layout

Everything lives in `main.titan`:

- **Schema types (`Coordinate`, `Finding`, `Observation`):** `Coordinate` holds `lat_deg` and `lon_deg`; `union Finding` defines `ice_plume(height_km: float)`, `methane_lake(area_km2: float)`, and `clear_sky()`; `Observation` nests both beside optional `note: string?`.

- **`describe_finding(finding: Finding): string`:** Exhaustive `case` formatter turning each union variant into display text.

- **`main`:** Encodes an `Observation` value, decodes it back via `json.decode`, verifies `reencoded == encoded`, and attempts to decode a schema-invalid payload inside `do ... catch`.

## Key patterns worth reading

- **Configurable union discriminator (`tag_field("kind")`):** Passing `EncodeOption.tag_field("kind")` and `DecodeOption.tag_field("kind")` aligns both sides on `{"kind":"methane_lake","area_km2":400000.0}` (with float markers preserved) and `{"kind":"clear_sky"}` for payloadless variants.

- **Runtime schema descriptors (`titan.reflect`):** `reflect.Type.is_named(reflect.NamedType("main.Observation"))` builds a `reflect.Type` descriptor that `json.decode` resolves against the compiler-emitted schema for `Observation`—including nested `Coordinate`, `Finding`, and `note: string?`.

- **Pinpoint schema diagnostics (`json.Error`):** On the schema-invalid Enceladus payload where `lon_deg` is `"north"`, `json.decode` raises a `json.Error` with `code=type_mismatch` and `path=$["site"]["lon_deg"]`, pointing straight to the failing field.

## Running and experimenting

Click **Run** in the Playground to print the encoded JSON, the decoded record fields, `exact round-trip match: true`, and the `type_mismatch` error on the schema-invalid payload.

### Things to try

- Replace `Finding.methane_lake(400000.0)` with `Finding.ice_plume(250.0)` or `Finding.clear_sky()` and pass `nil` for `note` to inspect how optional fields and unit variants serialize.
- Rename the discriminator from `"kind"` to `"type"` in both `EncodeOption.tag_field` and `DecodeOption.tag_field` (and inside `bad`) to test custom wire schemas.
- Test union-tag validation: in `bad`, first change `"lon_deg":"north"` to a valid number (`180.0`) so decoding reaches `"finding"`, then change `"kind":"clear_sky"` to `"kind":"geyser"` and inspect the reported `code`, `path`, and `message`.
