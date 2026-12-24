# App logic tests

These test the app's own logic (`src/lib`): what the driver's next step is, how an e-signature is built, where a push
opens, and so on. Several also import the server's code (`../../api/src`) to check that both sides agree, for example
that the app and the server produce the same text for a missing POD page.

Run them with Bun, from this folder's parent:

```
cd app
bun test test
```

They need no server and no database. They are not part of the app's `tsc` typecheck (`test` is excluded in
`tsconfig.json`): they use `bun:test`, which the app's React Native types do not know.
