# pleico as single files that need nothing else, for other machines: static ones for Linux, and one for
# macOS that only needs the system. All are built on x86-64 Linux. Clang compiles, as it does for Blood
# anyway, and zig links, because it brings a libc and a linker for every target.
{ lib, stdenv, stdenvNoCC, runCommand, linkFarm, writeShellScriptBin, unzip, bash, blood, bloodDeps, sqlite, zig, llvmPackages_19, pkgsCross, qemu-user }:
let
  clang = llvmPackages_19.clang-unwrapped;

  # `cpu`: Blood's own defaults leave out x86 before 2013 and ARM such as a Raspberry Pi 4.
  # `emulator`: runs the result on such an old one, where any newer instruction ends it.
  targets = {
    x86_64-linux = {
      zig = "x86_64-linux-musl"; blood = "x86_64-unknown-linux-musl"; cpu = "x86-64-v2"; musl = pkgsCross.musl64.musl;
      emulator = "${qemu-user}/bin/qemu-x86_64 -cpu Nehalem";
    };
    aarch64-linux = {
      zig = "aarch64-linux-musl"; blood = "aarch64-unknown-linux-musl"; cpu = "cortex-a53"; musl = pkgsCross.aarch64-multiplatform-musl.musl;
      emulator = "${qemu-user}/bin/qemu-aarch64 -cpu cortex-a53";
    };
    # The version is the oldest that Blood compiles for.
    aarch64-macos = { zig = "aarch64-macos.15.0"; blood = "aarch64-apple-darwin"; cpu = "apple-m1"; };
  };

  # Everything of SQLite in one file, of the same version as in the package for this machine.
  amalgamation = stdenv.mkDerivation {
    name = "sqlite-amalgamation-${sqlite.version}";
    inherit (sqlite) src;
    nativeBuildInputs = [ unzip ];
    configurePhase = "./configure --disable-tcl --disable-readline";
    buildPhase = "make sqlite3.c";
    installPhase = "install -Dm644 -t $out sqlite3.c";
    dontFixup = true;
  };

  build = name: target:
    let
      sqliteStatic = runCommand "sqlite-static-${name}-${sqlite.version}" { nativeBuildInputs = [ zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig
        mkdir -p $out/lib
        zig cc -target ${target.zig} -O2 -g0 ${sqlite.NIX_CFLAGS_COMPILE} -c ${amalgamation}/sqlite3.c -o sqlite3.o
        zig ar rcs $out/lib/libsqlite3.a sqlite3.o
      '';

      # Blood checks that this is there, and compiles vendor/pty against its headers.
      sysroot = linkFarm "musl-sysroot-${name}" {
        "usr/include/${target.zig}" = "${lib.getDev target.musl}/include";
        "usr/lib/${target.zig}" = "${lib.getLib target.musl}/lib";
      };

      # Blood wants a program called clang. It passes what to link in a file, `@FILE`. What is left out
      # is where to find a libc, which zig knows itself, and what its linker doesn't have.
      cc = writeShellScriptBin "clang" ''
        link=
        args=(-target ${target.zig} -L${sqliteStatic}/lib)
        for a in "$@"; do
          case $a in
            @*) link=1; args+=("$a") ;;
            --target=*|--sysroot=*|--gcc-toolchain=*|-B*|-L*|-F*|-fuse-ld=*|-Wl,--no-dependent-libraries|-Wl,--icf=*|-Wl,-z,nopack-relative-relocs|-Wl,--push-state|-Wl,--pop-state) ;;
            *) args+=("$a") ;;
          esac
        done
        [ -z "$link" ] || exec ${zig}/bin/zig cc "''${args[@]}"
        exec ${clang}/bin/clang ${lib.optionalString (!target ? musl) "-resource-dir=${lib.getLib clang}/lib/clang/19 -isystem ${zig}/lib/zig/libc/include/any-darwin-any"} "$@"
      '';
    in
    stdenvNoCC.mkDerivation {
      pname = "pleico-${name}";
      version = "0.1.0";
      src = lib.fileset.toSource { root = ../.; fileset = lib.fileset.unions [ ../package.blood ../package.lock ../workspace.blood ../vendor ../native ../src ../web ]; };
      nativeBuildInputs = [ blood ];
      env = {
        BLOOD_CC = "${cc}/bin/clang";
        BLOOD_CPU = target.cpu;
        LIBRARY_PATH = "${sqliteStatic}/lib";
      } // lib.optionalAttrs (target ? musl) { BLOOD_MUSL_SYSROOT = sysroot; };
      buildPhase = ''
        runHook preBuild
        export HOME=$TMPDIR/home BLOOD_PKG_CACHE=$TMPDIR/blood-deps ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig
        mkdir -p $HOME
        cp -r ${bloodDeps} $BLOOD_PKG_CACHE
        chmod -R u+w,go= $BLOOD_PKG_CACHE
        # Which version it is, see version.nix.
        sed -i 's/^const STAMP: str = ""$/const STAMP: str = "${import ./version.nix { inherit lib; }}"/' src/version.blood
        grep -q 'STAMP: str = "0' src/version.blood
        blood --frozen build pleico.main --target ${target.blood} -o pleico
        runHook postBuild
      '';
      # Starts it with nothing around it: its server has to come up and serve the page.
      doCheck = target ? emulator;
      checkPhase = ''
        runHook preCheck
        printf '#!%s\nexec %s "$@"\n' ${bash}/bin/bash "${target.emulator or ""} $PWD/pleico" > run
        chmod +x run
        env -i PATH=$PATH TMPDIR=$TMPDIR PLEICO_SHARE=$PWD PLEICO_EXE=$PWD/run ./run smoke
        runHook postCheck
      '';
      installPhase = ''
        runHook preInstall
        install -Dm755 pleico $out/bin/pleico
        runHook postInstall
      '';
      # Changing the file would break the signature that macOS wants, and there is nothing to fix.
      dontFixup = true;
      # Nothing in it may lead to the Nix store, where other machines have nothing.
      allowedReferences = [ ];
      meta.mainProgram = "pleico";
    };

  files = lib.mapAttrs' (name: target: lib.nameValuePair "pleico-${name}" (build name target)) targets;
in
files // {
  # What the server offers.
  downloads = runCommand "pleico-downloads" { allowedReferences = [ ]; } ''
    mkdir $out
    ${lib.concatStrings (lib.mapAttrsToList (name: file: "cp ${file}/bin/pleico $out/${name}\n") files)}
    cd $out
    sha256sum pleico-* > SHA256SUMS
    echo ${import ./version.nix { inherit lib; }} > VERSION
  '';
}
