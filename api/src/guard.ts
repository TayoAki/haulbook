// One failing callback must not take the API down for every customer.
//
// Bun, like Node, ends the process when an error escapes a timer or network callback, or when a promise rejects and
// nothing is waiting on it. Route handlers are covered by api.onError, but code that runs outside a handler's own
// awaits is not: a library that throws inside a socket callback (the FTP library did, on a password with a line
// break), or background work started without a catch. Either would stop the server for everyone, from one request.
//
// With keepServing() on, such an error is logged with a marker to search the log for, and the server keeps answering.
// Call it once startup has finished, so a failure during startup (database, migrations) still stops the process and
// the deploy's health check fails.

type Log = (what: string, err: unknown) => void;

export function keepServing(log: Log = (what, err) => console.error(what, err)) {
  process.on('uncaughtException', (err) => log('UNCAUGHT error outside a request (the server kept running):', err));
  process.on('unhandledRejection', (err) => log('UNHANDLED promise rejection (the server kept running):', err));
}
