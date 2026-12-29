{
  description = "pleico: a small self-hosting web agent written in Blood";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      each = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      packages = each (pkgs: rec {
        blood = pkgs.callPackage ./nix/blood.nix { };
        sqliteStatic = pkgs.callPackage ./nix/sqlite-static.nix { };
        pleico = pkgs.callPackage ./nix/pleico.nix { inherit blood sqliteStatic; };
        default = pleico;
      });
      checks = each (pkgs:
        let inherit (self.packages.${pkgs.stdenv.hostPlatform.system}) pleico;
        in { inherit pleico; } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          browser = pkgs.callPackage ./nix/browser-check.nix { inherit pleico; };
        });
      devShells = each (pkgs: {
        default = pkgs.mkShell {
          # Blood finds SQLite here.
          LIBRARY_PATH = "${self.packages.${pkgs.stdenv.hostPlatform.system}.sqliteStatic}/lib";
          packages = [
            self.packages.${pkgs.stdenv.hostPlatform.system}.blood
            pkgs.llvmPackages_19.clang
            pkgs.llvmPackages_19.lld
            pkgs.nodejs_22
            pkgs.git
            pkgs.ripgrep
            pkgs.sqlite
          ];
        };
      });
    };
}
