# Sourced by scripts/node-install.sh. The unit of a shift on a node, made from the one the main server runs
# (packages/shift-host/systemd/company-shift@.service): every line of it, the limits included, but the few that name the machine.
# Two copies of its own in node-install.sh had no limit, and one shift could take all of the machine.

# The slice of the shifts on a node: the one systemd gives an instance of company-shift@ with no Slice=, which is where they
# ran before the limits, and not app-shifts.slice. Measured on systemd 255: when a daemon-reload brings a running unit
# another Slice=, the memory controller goes off in its old slice, and the unit loses its limits, and hq its memory reading,
# until it starts again. In the slice it is already in, the limits reach the shifts that are running too.
shift_slice_node() { # <user|system>
  if [[ "$1" == system ]]; then printf '%s' 'system-company\x2dshift.slice'; else printf '%s' 'app-company\x2dshift.slice'; fi
}

# What a shift may hold there before the kernel slows it down. On its own machine hq raises the template's 4G while there is memory
# free (packages/hq/src/memory-limit.ts); it does not do that on another one, and at a fixed 4G one big build stands still.
SHIFT_MEMORY_HIGH_NODE=8G

# shift_unit_node <template> <node> <home> <engine> <state dir> <PATH> <user|system>
shift_unit_node() {
  T_NODE="$2" T_HOME="$3" T_ENGINE="$4" T_STATE="$5" T_PATH="$6" T_KIND="$7" T_SLICE="$(shift_slice_node "$7")" T_HIGH="$SHIFT_MEMORY_HIGH_NODE" awk '
    BEGIN { e = ENVIRON["T_ENGINE"]; h = ENVIRON["T_HOME"]; system_ = ENVIRON["T_KIND"] == "system"
      print "# Written by agent-company scripts/node-install.sh from packages/shift-host/systemd/company-shift@.service: one task"
      print "# shift of hq on the main server (nodes.ts). Do not edit here; the why of each line is there." }
    /^#/ { next }
    /^Description=/ { print $0 " (node " ENVIRON["T_NODE"] ")"; n++; next }
    /^Environment=PATH=/ {
      print "Environment=HOME=" h
      # The shifts run as root there (the node has no other user, and none is added: dir-0005). Claude Code refuses
      # bypassPermissions as root unless told this is a machine of its own; this node is one, for these shifts.
      if (system_) print "Environment=IS_SANDBOX=1"
      print "Environment=PATH=" ENVIRON["T_PATH"]; print "WorkingDirectory=" h; n++; next }
    /^ExecStart=/ { print "ExecStart=/usr/bin/env node " e "/packages/shift-host/src/cli.ts --args-file " ENVIRON["T_STATE"] "/shifts/%i/host-args.json"; n++; next }
    /^Slice=/ { print "Slice=" ENVIRON["T_SLICE"]; n++; next }
    /^MemoryHigh=/ { print "MemoryHigh=" ENVIRON["T_HIGH"]; n++; next }
    /^WantedBy=/ { print system_ ? "WantedBy=multi-user.target" : $0; n++; next }
    { print }
    END { if (n != 6) { print "shift-unit: the template is not as expected" > "/dev/stderr"; exit 1 } }' "$1"
}
