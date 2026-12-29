# The Blood compiler, from its official release archives (it is not in nixpkgs).
{ lib, stdenv, fetchurl, autoPatchelfHook, makeWrapper, llvmPackages_19 }:
let
  version = "0.0.26";
  archives = {
    x86_64-linux = { host = "linux-x86_64"; hash = "sha256:48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6"; };
    aarch64-linux = { host = "linux-arm64"; hash = "sha256:5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870"; };
    aarch64-darwin = { host = "macos-arm64"; hash = "sha256:d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028"; };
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
