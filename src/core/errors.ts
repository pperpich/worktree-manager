/**
 * Base error type for all `core/` failures. `core/` never prints or calls
 * process.exit — it only throws. `cli/` is responsible for catching
 * `WtmError` and turning it into a printed message + exit code.
 */
export class WtmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WtmError";
  }
}
