# Saturn's Moons

A two-module console introduction to Titan's nominal type system. The program prints a table of five major Saturnian moons—converting orbital periods from days to hours via a record method—and describes two spacecraft missions with a tagged `union` and `case` matching.

## What it showcases

| Area | Highlights |
| --- | --- |
| Multi-module imports | `local moons = import "moons"` across `.titan` files |
| Value records | `record Moon` with `const` fields and positional construction |
| Methods | `Moon:period_hours()` and `Probe:describe()` using `self` |
| Tagged unions | `union Probe` (`orbiting`, `flyby`, `landed`) and `case` matching |
| Named construction | `Probe.orbiting { target = "Saturn", year = 2004 }` |
| Console formatting | `io.print`, `string.format` |

## Code layout

| File | Role |
| --- | --- |
| `moons.titan` | Exports `Moon`, `Moon:period_hours()`, and `saturnian()` (five moons by radius) |
| `main.titan` | Defines `union Probe`, `Probe:describe()`, and `main(_args)` |

`main.titan` loads the `{moons.Moon}` array from `moons.saturnian()`, prints each moon's radius and `period_hours()`, and formats two `Probe` values for Cassini and Huygens.

## Key patterns worth reading

- **Export visibility by default (`moons.titan`, `main.titan`):** Top-level declarations without `local`—such as `Moon`, `Moon:period_hours`, and `saturnian`—are exported from the module. In `main.titan`, `Probe:describe` stays `local function` because only `main` calls it.

- **Immutable value records (`moons.titan`):** Marking all three fields of `Moon` as `const` prevents mutation after construction while keeping positional initialization short (`Moon("Titan", 2574.7, 15.945)`).

- **Exhaustive `case` destructuring (`main.titan`):** `Probe:describe()` covers all three variants of `Probe` without an `else` branch, unpacking multi-field variants by name (`when orbiting { target, year }`) and `flyby(target)` positionally. Adding a variant to `Probe` leaves `Probe:describe()` with a missing return path, which the compiler rejects.

## Running and experimenting

Click **Run** in the Playground to print the five-moon radius and period table (starting with Titan at `2574.7 km` and `382.7 h`) followed by the Cassini and Huygens mission lines (`Huygens: landed on Titan at Adiri`).

### Things to try

- Insert `Moon("Tethys", 531.1, 1.888)` between `Dione` and `Enceladus` (or append `Moon("Mimas", 198.2, 0.942)` at the end) in `moons.saturnian()` to keep the list ordered by descending radius.
- Add a fourth variant `retired(target: string, year: integer)` to `union Probe` in `main.titan` and observe the compiler diagnostic on `Probe:describe()` before adding its `when` branch.
- Append `Probe.flyby("Enceladus")` to `missions` in `main.titan` and print `missions[3]:describe()`.
