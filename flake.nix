{
  description = "pleico: a small self-hosting web agent written in Blood";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      each = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      nixosModules.default = import ./nix/module.nix self;
      packages = each (pkgs:
        let
          blood = pkgs.callPackage ./nix/blood.nix { };
          sqliteStatic = pkgs.callPackage ./nix/sqlite-static.nix { };
          pleico = pkgs.callPackage ./nix/pleico.nix { inherit blood sqliteStatic; };
        in {
          inherit blood sqliteStatic pleico;
          default = pleico;
        } // nixpkgs.lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux")
          # pleico-x86_64-linux, pleico-aarch64-linux, pleico-aarch64-macos and downloads
          (removeAttrs (pkgs.callPackage ./nix/static.nix { inherit blood; inherit (pleico) bloodDeps; }) [ "override" "overrideDerivation" ]));
      checks = each (pkgs:
        let inherit (self.packages.${pkgs.stdenv.hostPlatform.system}) pleico;
        in { inherit pleico; } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          browser = pkgs.callPackage ./nix/browser-check.nix { inherit pleico; };
        } // pkgs.lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
          inherit (self.packages.x86_64-linux) downloads;
          # That the module makes a system, without building one.
          module = let
            system = nixpkgs.lib.nixosSystem {
              system = "x86_64-linux";
              modules = [ self.nixosModules.default {
                boot.isContainer = true;
                system.stateVersion = nixpkgs.lib.trivial.release;
                services.pleico = { enable = true; address = "::"; port = 80; openFirewall = true; hostNames = [ "a.lan" "b.example" ]; };
              } ];
            };
          in pkgs.writeText "pleico-module" (builtins.unsafeDiscardStringContext "${system.config.system.build.toplevel.drvPath}\n${system.config.systemd.units."pleico.service".text}");
        });
      devShells = each (pkgs: {
        default = pkgs.mkShell {
          # Blood links SQLite from here, into the binary. Not LIBRARY_PATH: clang looks in /usr/lib before that,
          # and a shared SQLite there isn't found at run time.
          NIX_CFLAGS_LINK = "-L${self.packages.${pkgs.stdenv.hostPlatform.system}.sqliteStatic}/lib";
          packages = [
            self.packages.${pkgs.stdenv.hostPlatform.system}.blood
            pkgs.llvmPackages_19.clang
            pkgs.llvmPackages_19.lld
            pkgs.nodejs_22
            pkgs.git
            pkgs.ripgrep
            # Only the program. With the package itself the linker would find the shared library first,
            # and nothing would find that at run time.
            (pkgs.buildEnv { name = "sqlite3"; paths = [ pkgs.sqlite.bin ]; pathsToLink = [ "/bin" ]; })
          ];
        };
      });
    };
}
