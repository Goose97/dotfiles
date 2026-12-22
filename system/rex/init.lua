-- Migrated from kitty (/Users/goose/.config/kitty/kitty.conf)

-- kitty.conf:24  map cmd+n launch --type=os-window --cwd=current
rex.bind("cmd+n", "client.window.new")
-- kitty.conf:32  map cmd+j next_tab
rex.bind("cmd+j", "client.tab.next")
-- kitty.conf:34  map cmd+l next_window
rex.bind("cmd+l", "pane.focus_next")
rex.bind("cmd+h", "pane.focus_previous")
-- kitty.conf:33  map cmd+k previous_tab
-- Through a custom action that is always available, so with a single tab the
-- key is still handled and never falls back to the app's cmd+k session picker
rex.bind("cmd+k", "previous_tab_only")
-- Clear screen (overrides default cmd+g = Find Next)
rex.bind("cmd+g", "com.superlogical.terminal.clear")
rex.unbind("shift+cmd+g")
-- kitty.conf:16  map cmd+m next_layout (splits <-> stack)
rex.bind("cmd+m", "pane.zoom")

rex.action{
  name  = "previous_tab_only",
  title = "Show Previous Tab (No Fallback)",
  run   = function(ctx, args)
    rex.client.queue("client.tab.previous")
  end,
}

-- Flutter build pane: a floating pane labelled "flutter", driven from the
-- command palette (cmd+b shows or hides it)
local terminal = "com.superlogical.terminal"

local function find_flutter()
  local view = rex.session.view{}
  for _, win in ipairs(view.windows or {}) do
    for _, layer in ipairs(win.layers or {}) do
      for _, b in ipairs(layer.blocks or {}) do
        if b.label == "flutter" then return layer, b end
      end
    end
  end
end

local function send_to_flutter(key)
  local _, b = find_flutter()
  if b then
    rex.block.call(terminal, "input", { block_id = b.block_id, parts = { { text = key } } })
  end
end

-- Run in the client checkout matching the current one (api checkout or worktree ->
-- client), else the main client clone: only the client has the desktop/mobile tasks
local flutter_script = [==[
dir=$(git rev-parse --show-toplevel 2>/dev/null)
dir=${dir/pancake-work-api/pancake-work-client}
[[ $dir == */pancake-work-client* && -d $dir ]] || dir=$HOME/workspace/pancake-work/pancake-work-client
cd $dir && print -r -- "$PWD \$ mise run $1 $2" && mise run $1 $2
exec zsh -l
]==]

-- Opens a floating "flutter" pane and runs the app from the client checkout.
-- If one already exists, shows it instead of starting a second run.
rex.action{
  name  = "flutter_run",
  title = "Flutter: Run App",
  run   = function(ctx)
    local layer = find_flutter()
    if layer then
      if layer.kind == "floating" then
        rex.session.set_layer_state{ layer_id = layer.layer_id, state = "normal", focus = true }
      end
      return
    end

    local target = rex.ui.pick{ title = "Run which app?", items = { "desktop", "mobile" } }
    if not target then return end

    -- First item is the default, so dev is one Enter away
    local server = rex.ui.pick{ title = "Which server?", items = { "dev", "local", "prod" } }
    if not server then return end

    local proc = rex.block.call(terminal, "process", { block_id = ctx.block_id }) or {}
    local cwd = (proc.foreground and proc.foreground.cwd) or ""

    rex.session.new_layer{
      bounds = { 0.1, 0.1, 0.8, 0.8 },
      focus  = true,
      layout = { block = {
        flavor  = "com.superlogical.terminal.shell",
        label   = "flutter",
        options = {
          cwd     = cwd,
          shell   = "none",
          -- Interactive login zsh so mise is activated; stays a shell after the run ends
          command = { "/bin/zsh", "-lic", flutter_script, "flutter_run", target, server },
        },
      } },
    }
  end,
}

-- The floating pane labelled `label`, searching only the active tab if `active_only`.
local function find_floating(view, label, active_only)
  for _, win in ipairs(view.windows or {}) do
    if not active_only or win.window_id == view.active_window_id then
      for _, layer in ipairs(win.layers or {}) do
        if layer.kind == "floating" then
          for _, b in ipairs(layer.blocks or {}) do
            if b.label == label then return layer end
          end
        end
      end
    end
  end
end

-- Opens a floating "elixir" pane in the focused pane's directory and runs the
-- API backend there. If one already exists, shows it instead of starting a second server.
rex.action{
  name  = "elixir_server",
  title = "Elixir: Run Server",
  run   = function(ctx)
    local layer = find_floating(rex.session.view{}, "elixir")
    if layer then
      rex.session.set_layer_state{ layer_id = layer.layer_id, state = "normal", focus = true }
      return
    end

    local proc = rex.block.call(terminal, "process", { block_id = ctx.block_id }) or {}
    local cwd = (proc.foreground and proc.foreground.cwd) or ""

    rex.session.new_layer{
      bounds = { 0.1, 0.1, 0.8, 0.8 },
      focus  = true,
      layout = { block = {
        flavor  = "com.superlogical.terminal.shell",
        label   = "elixir",
        options = {
          cwd     = cwd,
          shell   = "none",
          -- Interactive login zsh so mise is activated; stays a shell after the server stops
          command = { "/bin/zsh", "-lic", "mise server; exec zsh -l" },
        },
      } },
    }
  end,
}

-- Show or hide a floating pane: this tab's "review" pane (pi's review-map, from
-- `peanut review`) if it has one, else its "release-fix" pane (claude fixing a failed
-- build, from `peanut release`), else this tab's "flutter" and "elixir" panes.
rex.action{
  name  = "toggle_float",
  title = "Toggle Review / Release Fix / Flutter / Elixir Pane",
  run   = function()
    local view = rex.session.view{}
    local layer = find_floating(view, "review", true) or find_floating(view, "release-fix", true)
    if not layer then
      local flutter = find_floating(view, "flutter", true)
      local elixir = find_floating(view, "elixir", true)
      -- A tab with neither still reaches the flutter pane from another tab
      if not flutter and not elixir then flutter = find_floating(view, "flutter") end
      -- With both open, cmd+b cycles: flutter, then elixir, then hidden
      if flutter and elixir and flutter.state ~= "minimized" then
        rex.session.set_layer_state{ layer_id = flutter.layer_id, state = "minimized" }
        rex.session.set_layer_state{ layer_id = elixir.layer_id, state = "normal", focus = true }
        return
      end
      if elixir and (not flutter or elixir.state ~= "minimized") then
        layer = elixir
      else
        layer = flutter
      end
    end
    if not layer then return end
    if layer.state == "minimized" then
      rex.session.set_layer_state{ layer_id = layer.layer_id, state = "normal", focus = true }
    else
      rex.session.set_layer_state{ layer_id = layer.layer_id, state = "minimized" }
    end
  end,
}

-- Open review-map's HTML page (from `peanut review`) in the browser: the review of
-- the focused pane's checkout (review-N worktree or local changes), else the latest.
rex.action{
  name  = "review_open",
  title = "Review: Open Map",
  run   = function(ctx)
    local proc = rex.block.call(terminal, "process", { block_id = ctx.block_id }) or {}
    local cwd = (proc.foreground and proc.foreground.cwd) or ""
    -- Interactive login zsh: peanut, node (mise) and gh are on its PATH
    local r = rex.exec({ "/bin/zsh", "-lic", "peanut review open" }, cwd ~= "" and { cwd = cwd } or nil)
    if not r.ok then
      local err = (r.stderr or ""):gsub("\27%[[%d;]*m", ""):gsub("%s+$", "")
      local last = err:match("([^\n]*)$")
      rex.ui.pick{ title = "Review: " .. ((last and last ~= "") and last or "failed"), items = { "OK" } }
    end
  end,
}

rex.action{
  name  = "flutter_hot_reload",
  title = "Flutter: Hot Reload",
  run   = function() send_to_flutter("r") end,
}

rex.action{
  name  = "flutter_hot_restart",
  title = "Flutter: Hot Restart",
  run   = function() send_to_flutter("R") end,
}

-- kanata only grabs keyboards present when it starts, so run this after
-- reconnecting the external one. Opens a pane because sudo asks for a password.
rex.action{
  name  = "kanata_restart",
  title = "Kanata: Restart",
  run   = function()
    rex.session.new_layer{
      bounds = { 0.3, 0.35, 0.4, 0.3 },
      focus  = true,
      layout = { block = {
        flavor  = "com.superlogical.terminal.shell",
        label   = "kanata",
        options = {
          shell   = "none",
          -- Ends on success; stays open on failure so the error is readable
          command = { "/bin/zsh", "-c", "sudo launchctl kickstart -k system/dev.kanata || { echo 'Restart failed, press Enter to close'; read; }" },
        },
      } },
    }
  end,
}

-- Command palette on cmd+p (replaces the default Go to Anything binding);
-- shift+cmd+p no longer opens it
rex.bind("cmd+p", "client.palette.toggle")
rex.unbind("shift+cmd+p")

-- Show or hide this tab's review / release-fix pane, or else the floating flutter / elixir panes
rex.bind("cmd+b", "toggle_float")

-- Show or hide the sidebar
rex.bind("cmd+s", "client.sidebar.toggle")
