# Generics and Interfaces

A console example demonstrating parametric polymorphism and structural interfaces in Titan. The program defines a generic `Pair<|T, U|>` record, a structural `Measurable` interface satisfied by unrelated `Moon` and `Ring` records, a generic `foldl<|T, U|>` accumulator, and a constrained `larger<|T: Measurable|>` comparator that preserves concrete types.

## What it showcases

| Area | Highlights |
| --- | --- |
| Generic records | `record Pair<|T, U|>`, `Pair:map_second<|V|>` |
| Structural interfaces | `interface Measurable` (`label(): string`, `measure(): float`) |
| Generic functions | `foldl<|T, U|>`, `larger<|T: Measurable|>` |
| Interface constraints | `<|T: Measurable|>` returning concrete `T` without casts |
| Read-only array views | `items: const? {T}` in `foldl` |

## Code layout

Everything lives in `main.titan`:

- **Generic container (`Pair<|T, U|>`, `Pair:map_second<|V|>`):** Stores `const` fields `first: T` and `second: U`, and transforms `second` through `function (U): (V)` into `Pair<|T, V|>`.

- **Interface and conforming records (`Measurable`, `Moon`, `Ring`):** `Moon` defines `label()` (`self.name`) and `measure()` (`self.radius_km`); `Ring` defines `label()` (`self.name .. " ring"`) and `measure()` (`self.width_km`).

- **Polymorphic helpers (`foldl`, `larger`):** `foldl` reduces any `{T}` with an initial accumulator and combine closure; `larger` compares two `Measurable` values via `b:measure() > a:measure()`.

- **`main`:** Finds the largest moon, widest ring, combined moon radius, and Titan's diameter via `radius_pair:map_second`.

## Key patterns worth reading

- **Why `larger` uses `<|T: Measurable|>` instead of bare `Measurable`:** Taking and returning `Measurable` would erase the concrete record type. Constraining `T: Measurable` lets `main` read `biggest_moon.radius_km` and `widest_ring.width_km` directly on the returned values without casts.

- **Structural satisfaction without coupling (`Moon`, `Ring`):** Neither `Moon` nor `Ring` names `Measurable` in its declaration. `foldl` itself is unconstrained; calling `larger(best, moon)` inside the closure supplies the structural `Measurable` requirement, which both records satisfy automatically.

- **Bidirectional type inference (`main`):** None of the calls to `foldl`, `larger`, `Pair`, or `map_second` spell out `<|...|>` brackets. Titan infers `T`, `U`, and `V` from the arguments and propagates parameter types into inline closures (`function (best, moon)` and `function (r)`).

## Running and experimenting

Click **Run** in the Playground to print the largest moon (`Titan`, `2574.7 km`), widest ring (`B ring`, `25500 km`), combined moon radius (`3590.6 km`), and Titan's diameter (`5149.4 km`).

### Things to try

- Define a third record `Storm` with `name: string` and `diameter_km: float`, add `label()` and `measure()` methods, and pass a `{Storm}` array to `foldl` and `larger`.
- Add `Pair:swap(): Pair<|U, T|>` to `Pair<|T, U|>` and print the swapped `diameter_pair`.
- Write a generic `smaller<|T: Measurable|>(a: T, b: T): T` helper to find the smallest moon (`Enceladus`) and narrowest ring (`A ring`).
