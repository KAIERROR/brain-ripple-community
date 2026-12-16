# Signing chain

`DeveloperIDG2CA.cer` is Apple's public **Developer ID Certification Authority (G2)** intermediate certificate,
downloaded from https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer (valid until 2031-09-17).
It holds no secret. `scripts/keychain.mjs` checks its SHA-256 and imports it into the temporary build keychain, so
`codesign` can build the chain Developer ID Application → G2 → Apple Root CA on a Mac that does not have the
intermediate installed (without it: "unable to build chain to self-signed root", `errSecInternalComponent`).

SHA-256: `f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a`
