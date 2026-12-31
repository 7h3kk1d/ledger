#!/bin/zsh
# Run once on the Mac, in Terminal (not over SSH): puts the Apple Development identity into a
# keychain of its own, so builds started over SSH can sign. The login keychain stays locked in
# SSH sessions, which is why codesign fails there with errSecInternalComponent.
#
#   1. Keychain Access → login → My Certificates → "Apple Development: …" → Export… → a .p12
#      (pick any export password; this script asks for it and never stores it)
#   2. zsh scripts/mac-signing-keychain.sh ~/Desktop/Certificates.p12
#
# What it makes: ~/Library/Keychains/ios-build.keychain-db holding only that identity, and
# ~/.ios-build/keychain-pass (mode 600), the random password scripts/ios uses to unlock it.
set -euo pipefail

p12=${1:?usage: mac-signing-keychain.sh <exported .p12>}
kc=~/Library/Keychains/ios-build.keychain-db
dir=~/.ios-build
mkdir -p $dir && chmod 700 $dir
[[ -s $dir/keychain-pass ]] || openssl rand -hex 24 > $dir/keychain-pass
chmod 600 $dir/keychain-pass
pass=$(<$dir/keychain-pass)

[[ -f $kc ]] || security create-keychain -p "$pass" $kc
security set-keychain-settings $kc # no auto-lock timeout
security unlock-keychain -p "$pass" $kc

read -rs "p12pass?Export password for $p12: "; echo
security import "$p12" -k $kc -P "$p12pass" -T /usr/bin/codesign -T /usr/bin/security
unset p12pass
# let codesign use the key without a GUI prompt
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" $kc >/dev/null

# add to the user's keychain search list, keeping what's there
existing=(${(f)"$(security list-keychains -d user | tr -d ' "')"})
(( ${existing[(Ie)$kc]} )) || security list-keychains -d user -s $kc $existing

echo "Identities in $kc:"
security find-identity -v -p codesigning $kc
rm -P "$p12" && echo "Deleted $p12."
