# Changelog

## [1.9.0](https://github.com/geterrilo/cli/compare/v1.8.0...v1.9.0) (2026-12-24)


### Features

* add ship to deploy a release in one command ([ff8742e](https://github.com/geterrilo/cli/commit/ff8742ee7bd8b6eceec50203cf3f2258084fbb58)), closes [#62](https://github.com/geterrilo/cli/issues/62)
* **sourcemap:** write the release into the build with inject --release ([eb1ff6c](https://github.com/geterrilo/cli/commit/eb1ff6cbddadabe6ed74c8069d833a4c6827d89a)), closes [#61](https://github.com/geterrilo/cli/issues/61)


### Bug Fixes

* **run:** mask a secret given as the first word of the command ([9977023](https://github.com/geterrilo/cli/commit/99770235faf62b15cad5e97955dbacd0442e938e)), closes [#67](https://github.com/geterrilo/cli/issues/67)
* **run:** mask API_KEY=... and never show the value of an unknown option ([c1b52a6](https://github.com/geterrilo/cli/commit/c1b52a6021f43323419741b68f6203a779c1f6f9)), closes [#69](https://github.com/geterrilo/cli/issues/69)

## [1.8.0](https://github.com/geterrilo/cli/compare/v1.7.0...v1.8.0) (2026-12-24)


### Features

* **release:** propose a release version, readable with --calver ([42e33aa](https://github.com/geterrilo/cli/commit/42e33aa788bc5afa74c0597b3d47c3a94ef5355a)), closes [#60](https://github.com/geterrilo/cli/issues/60)

## [1.7.0](https://github.com/geterrilo/cli/compare/v1.6.0...v1.7.0) (2026-12-20)


### Features

* **deps:** send the provenance of each npm package in deps upload ([6c8c669](https://github.com/geterrilo/cli/commit/6c8c669cf3e37c29ddde46fe2c8cd5d4ad0a6d07)), closes [#58](https://github.com/geterrilo/cli/issues/58)

## [1.6.0](https://github.com/geterrilo/cli/compare/v1.5.0...v1.6.0) (2026-12-20)


### Features

* **deps:** add --workspace for pnpm monorepos and skip optional peers ([1b2c4b4](https://github.com/geterrilo/cli/commit/1b2c4b4a51391d6f97c71f9b5a8b03495a7a6ccf)), closes [#56](https://github.com/geterrilo/cli/issues/56)

## [1.5.0](https://github.com/geterrilo/cli/compare/v1.4.1...v1.5.0) (2026-12-19)


### Features

* **deps:** send the declared Node.js runtime in deps upload ([534df07](https://github.com/geterrilo/cli/commit/534df078e1c43bc5f8e6cbbe6112abd19ea282b2)), closes [#54](https://github.com/geterrilo/cli/issues/54)

## [1.4.1](https://github.com/geterrilo/cli/compare/v1.4.0...v1.4.1) (2026-12-19)


### Bug Fixes

* **deps:** read the project document of multi-document pnpm lock files ([ddf87dc](https://github.com/geterrilo/cli/commit/ddf87dcb85bc1dbc7d856b0283a884d9c7a0b938))

## [1.4.0](https://github.com/geterrilo/cli/compare/v1.3.2...v1.4.0) (2026-12-19)


### Features

* **deps:** add deps upload to send the production dependencies of a release ([6f3ade0](https://github.com/geterrilo/cli/commit/6f3ade032f2ef9b673bfd6f4dbfc161ce4a643cd)), closes [#48](https://github.com/geterrilo/cli/issues/48)

## [1.3.2](https://github.com/geterrilo/cli/compare/v1.3.1...v1.3.2) (2026-12-13)


### Bug Fixes

* **scrub:** apply the rules of @errilo/scrub 0.1.4 ([aed3164](https://github.com/geterrilo/cli/commit/aed3164373ecb4d3b62e9ffb92e97a031bf5f5a8))

## [1.3.1](https://github.com/geterrilo/cli/compare/v1.3.0...v1.3.1) (2026-12-12)


### Bug Fixes

* **scrub:** apply the rules of @errilo/scrub 0.1.2 ([bca917e](https://github.com/geterrilo/cli/commit/bca917e4adb0205427efe4796aef1bb71588864f))

## [1.3.0](https://github.com/geterrilo/cli/compare/v1.2.0...v1.3.0) (2026-12-12)


### Features

* add scrub to show what Errilo filters out of an event ([bf8677b](https://github.com/geterrilo/cli/commit/bf8677bb67960a3226b116d0c9f632b1253a3c5d)), closes [#27](https://github.com/geterrilo/cli/issues/27)

## [1.2.0](https://github.com/geterrilo/cli/compare/v1.1.0...v1.2.0) (2026-12-11)


### Features

* add event view to print the JSON of an event ([2f5c305](https://github.com/geterrilo/cli/commit/2f5c305c9702f3feb555f491964962a0af2f3788)), closes [#42](https://github.com/geterrilo/cli/issues/42)

## [1.1.0](https://github.com/geterrilo/cli/compare/v1.0.0...v1.1.0) (2026-12-06)


### Features

* add deploy check to block a deployment that breaks ([15078ce](https://github.com/geterrilo/cli/commit/15078ce8dfe8555c092594ac86c3604d0a88c316)), closes [#20](https://github.com/geterrilo/cli/issues/20)

## [1.0.0](https://github.com/geterrilo/cli/compare/v0.1.3...v1.0.0) (2026-12-06)


### Miscellaneous Chores

* release 1.0.0 ([a5f5957](https://github.com/geterrilo/cli/commit/a5f59573de093c3de7e19e8c7cf32cb648111bf8))

## [0.1.3](https://github.com/geterrilo/cli/compare/v0.1.2...v0.1.3) (2026-12-06)


### Features

* publish musl binaries for Alpine ([d17b94a](https://github.com/geterrilo/cli/commit/d17b94a30bc132f27117c7724945f4a98fe3b316)), closes [#34](https://github.com/geterrilo/cli/issues/34)

## [0.1.2](https://github.com/geterrilo/cli/compare/v0.1.1...v0.1.2) (2026-12-05)


### Features

* add run to report the failure of a command without an SDK ([091c314](https://github.com/geterrilo/cli/commit/091c3143117169b07deec8c0c92fd7ce0c710a0c)), closes [#17](https://github.com/geterrilo/cli/issues/17)
* **auth:** log in with a device code, keep the token in the keychain ([13bdb1c](https://github.com/geterrilo/cli/commit/13bdb1ce624c014f2fd1496c57e17537688680af)), closes [#14](https://github.com/geterrilo/cli/issues/14)
* **context:** give an issue to any agent, without MCP ([aeffdb0](https://github.com/geterrilo/cli/commit/aeffdb02b053332bf677451322580e0e479a6278)), closes [#24](https://github.com/geterrilo/cli/issues/24)
* **curl:** rebuild the request of an event as a curl command ([3b2e52b](https://github.com/geterrilo/cli/commit/3b2e52b7070f8dec729bcea18a523956539e225d)), closes [#23](https://github.com/geterrilo/cli/issues/23)
* **dev:** see the errors of the app in the terminal while developing ([4fed7a3](https://github.com/geterrilo/cli/commit/4fed7a336feb5b734af9aa8c69019a51bdb33ddf)), closes [#29](https://github.com/geterrilo/cli/issues/29)
* **docker:** publish an image on GHCR with each release ([d95f8ac](https://github.com/geterrilo/cli/commit/d95f8acc78a115f5617cfee8e75a7846b19cf698)), closes [#6](https://github.com/geterrilo/cli/issues/6)
* **doctor:** check what keeps Errilo from receiving or using the errors ([d676c64](https://github.com/geterrilo/cli/commit/d676c6498f35118ead940d3f8f542b429866f2ab)), closes [#18](https://github.com/geterrilo/cli/issues/18)
* **doctor:** explain why the stack trace of an event is minified ([c1e1261](https://github.com/geterrilo/cli/commit/c1e12619141570ef4c3610048eae7f1a2f817573)), closes [#19](https://github.com/geterrilo/cli/issues/19)
* **homebrew:** install with brew install geterrilo/tap/errilo-cli ([7e42682](https://github.com/geterrilo/cli/commit/7e4268259b40c3f5d505c2a137b062673fda5ebe)), closes [#5](https://github.com/geterrilo/cli/issues/5)
* **ingest:** send Python tracebacks and PHP stack traces from text logs ([7d9841e](https://github.com/geterrilo/cli/commit/7d9841e713259ae6e36a5210bba5ed220931560d)), closes [#16](https://github.com/geterrilo/cli/issues/16)


### Bug Fixes

* **dev:** read a source map again when it is rewritten within a millisecond ([2e0d729](https://github.com/geterrilo/cli/commit/2e0d7292dda09c5f9982acaa5732bde7ff4dbbb3))

## [0.1.1](https://github.com/geterrilo/cli/compare/v0.1.0...v0.1.1) (2026-12-05)


### Features

* add install scripts for Linux, macOS and Windows ([9830fc1](https://github.com/geterrilo/cli/commit/9830fc13be5e04d32285d5781cf031f18557eda1)), closes [#4](https://github.com/geterrilo/cli/issues/4)

## 0.1.0 (2026-12-05)


### Features

* add ingest to send the errors of JSON logs without an SDK ([8e074f7](https://github.com/geterrilo/cli/commit/8e074f7d6ba8735cbe2601185dbd11fb536e558c)), closes [#15](https://github.com/geterrilo/cli/issues/15)
* explain the v3 syntax and the commands not covered ([5c7bf95](https://github.com/geterrilo/cli/commit/5c7bf95c45cb8b7174a6bf54edf6a51bc8b8be75)), closes [#13](https://github.com/geterrilo/cli/issues/13)
* read Sentry CLI v4 compatible configuration ([c8448a2](https://github.com/geterrilo/cli/commit/c8448a23cdc9d430500c2d7c54be3d677871e37d)), closes [#7](https://github.com/geterrilo/cli/issues/7)
* **release:** add release create, finalize and view ([91158a3](https://github.com/geterrilo/cli/commit/91158a3c9c6da4c521de9a81876cf4962332f0fe)), closes [#10](https://github.com/geterrilo/cli/issues/10)
* **release:** add release deploy and release deploys ([15ac4e7](https://github.com/geterrilo/cli/commit/15ac4e7ca6df4d083c17a52865fc193238bffaea)), closes [#12](https://github.com/geterrilo/cli/issues/12)
* **release:** add release set-commits ([139491f](https://github.com/geterrilo/cli/commit/139491f6120aad0bbef39824747bb363876a1920)), closes [#11](https://github.com/geterrilo/cli/issues/11)
* **sourcemap:** add sourcemap inject ([c1506c1](https://github.com/geterrilo/cli/commit/c1506c1a17f772e9e01fe0712a1cdeeeb8a21bba)), closes [#8](https://github.com/geterrilo/cli/issues/8)
* **sourcemap:** add sourcemap upload ([1d6234e](https://github.com/geterrilo/cli/commit/1d6234e25baa53b0f937d1374e445068bae5f366)), closes [#9](https://github.com/geterrilo/cli/issues/9)


### Bug Fixes

* **sourcemap:** only use .map files that parse as source maps ([7c22fd1](https://github.com/geterrilo/cli/commit/7c22fd111cbe789d33e307020e4f3281da03e94d))
