# The Blood compiler, from its official release archives (it is not in nixpkgs).
{ lib, stdenv, fetchurl, autoPatchelfHook, makeWrapper, llvmPackages_19 }:
let
  version = "0.0.28";
  archives = {
    x86_64-linux = { host = "linux-x86_64"; hash = "sha256:6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b"; };
    aarch64-linux = { host = "linux-arm64"; hash = "sha256:657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce"; };
    aarch64-darwin = { host = "macos-arm64"; hash = "sha256:67037f4b13d6e8eacfd9f320dac2a02f9f6fe393263bed06d02ba281db2d9ee1"; };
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
