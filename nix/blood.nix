# The Blood compiler, from its official release archives (it is not in nixpkgs).
{ lib, stdenv, fetchurl, autoPatchelfHook, makeWrapper, llvmPackages_19 }:
let
  version = "0.0.27";
  archives = {
    x86_64-linux = { host = "linux-x86_64"; hash = "sha256:cf8ed8424b7a6bf28425c3464ba9f4d4c005bd0a3c424a14df612ece0e28878a"; };
    aarch64-linux = { host = "linux-arm64"; hash = "sha256:ad4bcbe4fe12e65ca046b0d20f3ee0da6071c7149c9a466cf1626da9133971a8"; };
    aarch64-darwin = { host = "macos-arm64"; hash = "sha256:cc95dee3f8a31e936fe7514a99278d6b0498cbb72079a117b37cb08515e1ce2a"; };
  };
  archive = archives.${stdenv.hostPlatform.system};
in
stdenv.mkDerivation {
  pname = "blood";
  inherit version;
  src = fetchurl {
    url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-${archive.host}.tar.gz";
    inherit (archive) hash;
  };
  sourceRoot = ".";
  nativeBuildInputs = [ makeWrapper ] ++ lib.optional stdenv.hostPlatform.isLinux autoPatchelfHook;
  buildInputs = [ stdenv.cc.cc.lib ];
  dontStrip = true;
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/blood $out/bin
    cp -a blood blood-dev std-store share LICENSE THIRD-PARTY-NOTICES.md $out/lib/blood/
    # Blood shells out to clang and lld to link; the pin in package.blood must not trigger a download.
    makeWrapper $out/lib/blood/blood $out/bin/blood \
      --set-default BLOOD_CC ${llvmPackages_19.clang}/bin/clang \
      --set-default BLOOD_TOOLCHAIN local \
      --prefix PATH : ${lib.makeBinPath [ llvmPackages_19.clang llvmPackages_19.lld ]}
    runHook postInstall
  '';
  meta = {
    description = "Compiler for the Blood programming language";
    homepage = "https://blood-lang.org";
    license = lib.licenses.mit;
    platforms = builtins.attrNames archives;
    mainProgram = "blood";
  };
}
