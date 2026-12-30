# pleico as a service of a NixOS machine: a user of its own, whose home has the projects, and the programs that
# its tasks find. In a flake: inputs.pleico.nixosModules.default, and services.pleico.enable = true.
self:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.pleico;
  inherit (lib) mkOption types;
  loopback = lib.hasPrefix "127." cfg.address || cfg.address == "::1";
  env = {
    PLEICO_PORT = toString cfg.port;
    PLEICO_LISTEN = cfg.address;
  } // lib.optionalAttrs (cfg.hostNames != [ ]) { PLEICO_HOST = lib.concatStringsSep "," cfg.hostNames; }
    // lib.optionalAttrs (cfg.proxy != null) { PLEICO_PROXY = cfg.proxy; }
    // cfg.environment;
  # The command line works on the service's state folder, so it has to run as its user.
  command = pkgs.writeShellScriptBin "pleico" ''
    run=(${pkgs.coreutils}/bin/env HOME=${lib.escapeShellArg cfg.home} ${lib.escapeShellArgs (lib.mapAttrsToList (n: v: "${n}=${v}") env)} ${lib.getExe cfg.package} "$@")
    case $(${pkgs.coreutils}/bin/id -un) in
      ${lib.escapeShellArg cfg.user}) exec "''${run[@]}" ;;
      root) exec ${pkgs.util-linux}/bin/runuser -u ${lib.escapeShellArg cfg.user} -- "''${run[@]}" ;;
      *) echo "pleico: run this as root or as ${cfg.user}, whose state it is" >&2; exit 1 ;;
    esac
  '';
in {
  options.services.pleico = {
    enable = lib.mkEnableOption "pleico, a web page with coding agents";
    package = mkOption {
      type = types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      defaultText = lib.literalMD "the package of pleico's flake";
      description = "The pleico to run. A release that pleico deployed itself goes before it.";
    };
    user = mkOption {
      type = types.str;
      default = "pleico";
      description = "The user it runs as. Tasks have all of this user's rights. `pleico` is made; any other has to be there.";
    };
    home = mkOption {
      type = types.path;
      default = "/var/lib/pleico";
      description = "That user's home folder, for the projects. The state is in .local/state/pleico in there.";
    };
    address = mkOption {
      type = types.str;
      default = "127.0.0.1";
      example = "::";
      description = "The IP address to listen on; :: is every one, IPv6 and IPv4. Unless it is this machine's own, pleico starts only once there is a password: `pleico passwd`, as root.";
    };
    port = mkOption {
      type = types.port;
      default = 7717;
      description = "The port of the web page.";
    };
    hostNames = mkOption {
      type = types.listOf types.str;
      default = [ ];
      example = [ "pleico.example" "box.lan" ];
      description = "The names by which the page is opened, besides localhost. pleico answers under no other. This needs a password, too.";
    };
    proxy = mkOption {
      type = types.nullOr types.str;
      default = null;
      example = "127.0.0.1";
      description = "The address of a reverse proxy, whose word on who is calling is believed.";
    };
    openFirewall = mkOption {
      type = types.bool;
      default = false;
      description = "Whether others may reach the port.";
    };
    path = mkOption {
      type = types.listOf (types.either types.package types.str);
      default = [ ];
      example = lib.literalExpression "[ pkgs.gcc pkgs.python3 ]";
      description = "More programs for tasks. They find those of the system as well.";
    };
    environment = mkOption {
      type = types.attrsOf types.str;
      default = { };
      example = { PLEICO_LOG = "debug"; };
      description = "More variables. They end up in the Nix store, which everybody can read, so keys belong into environmentFile, or into .env in the state folder.";
    };
    environmentFile = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "A file with variables such as ANTHROPIC_API_KEY=..., which systemd reads as root.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = cfg.openFirewall -> !loopback;
      message = "services.pleico.openFirewall does nothing while services.pleico.address is ${cfg.address}, which only this machine reaches.";
    }];

    users = lib.mkIf (cfg.user == "pleico") {
      users.pleico = {
        isSystemUser = true;
        group = "pleico";
        inherit (cfg) home;
        createHome = true;
        homeMode = "700";
        shell = pkgs.bashInteractive;
      };
      groups.pleico = { };
    };

    environment.systemPackages = [ command ];
    networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];

    systemd.services.pleico = {
      description = "pleico";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      environment = env // { HOME = cfg.home; };
      path = cfg.path ++ [ config.nix.package "/run/wrappers" "/run/current-system/sw" ]
        ++ (with pkgs; [ bashInteractive coreutils findutils gnugrep gnused gawk diffutils gnutar gzip xz which procps curl jq git openssh ripgrep apprise ]);
      serviceConfig = {
        User = cfg.user;
        ExecStart = "${lib.getExe cfg.package} up";
        WorkingDirectory = cfg.home;
        # Tasks and their commands go on while pleico restarts.
        KillMode = "process";
        Restart = "always";
        # Also how long it takes at most to notice a new password.
        RestartSec = 5;
      } // lib.optionalAttrs (cfg.environmentFile != null) { EnvironmentFile = cfg.environmentFile; }
        // lib.optionalAttrs (cfg.port < 1024) { AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ]; };
    };
  };
}
