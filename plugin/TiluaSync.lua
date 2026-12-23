-- tilua-sync: keeps this place the same as a project on this computer.
-- What the project maps is overwritten; everything else is left alone, and its
-- instance tree (names and classes) is sent back so the project can type it.
-- Installed by `tilua-sync init` and `tilua-sync connect`.

-- This file is also the runner a play test's game requires as a ModuleScript (see
-- "In the game's own VM" below): then it only defines what runs a script, and returns
local RUNNER = typeof(script) == "Instance" and script:IsA("ModuleScript")

local ChangeHistoryService = if RUNNER then nil else game:GetService("ChangeHistoryService")
local CollectionService = game:GetService("CollectionService")
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local ScriptEditorService = if RUNNER then nil else game:GetService("ScriptEditorService")
-- A game script may not call IsEdit (it lacks PluginOrOpenCloud); the runner is only ever in a play test
local IN_EDIT = not RUNNER and RunService:IsEdit()

local PROTOCOL = "1"
-- The tilua-sync that installed this file, filled in as it did: only a server of the
-- same version is connected to
local VERSION = "__VERSION__"
local FIRST_PORT = 34880
local PORT_COUNT = 5
-- Starts every line the plugin writes to Output, so a user can find and report them
local PREFIX = "[tilua-sync]:"

local function request(port, method, route, body)
	-- "localhost", not "127.0.0.1": Studio may refuse a request to a private IP address
	-- written out, while it lets one to localhost through
	local response = HttpService:RequestAsync({
		Url = `http://localhost:{port}{route}`,
		Method = method,
		Headers = {
			["Content-Type"] = "application/json",
			["X-Tilua-Sync"] = PROTOCOL,
			["X-Tilua-Sync-Version"] = VERSION,
		},
		Body = body,
	})
	if not response.Success then
		-- The server says why in { error }
		local decoded, said = pcall(HttpService.JSONDecode, HttpService, response.Body)
		local why = if decoded and type(said) == "table" and type(said.error) == "string" then `: {said.error}` else ""
		error(`HTTP {response.StatusCode}{why}`, 0)
	end
	return HttpService:JSONDecode(response.Body)
end

-- Asks each port `tilua-sync connect` may serve on for its project, in order.
-- Returns the first port and info that `accepts` takes; otherwise nil and why
-- nothing was taken, plus whether every port only refused the connection (nothing
-- is serving), so a caller can tell that apart from a request Studio blocked
local function probe(accepts)
	local reasons = {}
	local refused = true
	for port = FIRST_PORT, FIRST_PORT + PORT_COUNT - 1 do
		local ok, info = pcall(request, port, "GET", "/api/info")
		local why
		if not ok then
			why = tostring(info)
		elseif type(info) ~= "table" or tostring(info.protocol) ~= PROTOCOL then
			local theirs = if type(info) == "table" then tostring(info.protocol) else "none"
			why = `answered with protocol {theirs}, this plugin speaks {PROTOCOL}: restart \`tilua-sync connect\` so it installs its own plugin`
		elseif info.version ~= VERSION then
			-- A server from before it said its version sends none
			local mismatch = if info.version == nil then "an older version" else tostring(info.version)
			why = `this plugin is {VERSION} and tilua-sync is {mismatch}: restart Studio; if this stays, restart \`tilua-sync connect\``
		else
			why = accepts(info)
			if why == nil then
				return port, info
			end
		end
		if not string.find(why, "ConnectFail", 1, true) then
			refused = false
		end
		table.insert(reasons, { port = port, why = why })
	end
	-- One line when every port failed alike
	local same = true
	for _, reason in reasons do
		if reason.why ~= reasons[1].why then
			same = false
		end
	end
	local text
	if same then
		text = `ports {FIRST_PORT}-{FIRST_PORT + PORT_COUNT - 1}: {reasons[1].why}`
	else
		local parts = {}
		for _, reason in reasons do
			table.insert(parts, `{reason.port}: {reason.why}`)
		end
		text = table.concat(parts, "; ")
	end
	if refused then
		text ..= " (is `tilua-sync connect` running?)"
	end
	return nil, text, refused
end

--------------------------------------------------------------------------------
-- Output, to `tilua-sync logs`: in every DataModel the plugin runs in
--------------------------------------------------------------------------------

-- How many lines wait to be sent, at most: the oldest go first
local LOG_LIMIT = 10000
-- How much text goes in one request: Roblox refuses a body over 1 MB
local PART_SIZE = 200000
local LEVELS = {
	[Enum.MessageType.MessageOutput] = "info",
	[Enum.MessageType.MessageInfo] = "info",
	[Enum.MessageType.MessageWarning] = "warn",
	[Enum.MessageType.MessageError] = "error",
}
-- Lines waiting to be sent: this DataModel's, and in a play test's server each
-- client's, which it sends on
local function newLogQueue()
	return { entries = {}, dropped = 0 }
end
-- Lets the oldest go once there are too many: a tenth at a time, as each time moves the rest
local function trimLogs(queue)
	local count = #queue.entries
	if count > LOG_LIMIT then
		local over = count - LOG_LIMIT + LOG_LIMIT // 10
		queue.entries = table.move(queue.entries, over + 1, count, 1, {})
		queue.dropped += over
	end
end

-- `text` in pieces of at most `size` bytes, none ending inside a character
local function split(text, size)
	local pieces, from = {}, 1
	while #text - from + 1 > size do
		local to = from + size - 1
		-- The byte after is the middle of a character: it goes with the next piece, whole
		for _ = 1, 3 do
			local after = string.byte(text, to + 1)
			if after < 0x80 or after > 0xBF then
				break
			end
			to -= 1
		end
		table.insert(pieces, string.sub(text, from, to))
		from = to + 1
	end
	table.insert(pieces, string.sub(text, from))
	return pieces
end

local function queueLog(queue, entry)
	for _, text in split(tostring(entry.text), PART_SIZE) do
		table.insert(queue.entries, { time = entry.time, level = entry.level, text = text })
	end
	trimLogs(queue)
end
local ownLogs = newLogQueue()

if not RUNNER then
	game:GetService("LogService").MessageOut:Connect(function(message, messageType)
		-- What the plugin says of itself is not the game's
		if string.sub(message, 1, #PREFIX) == PREFIX then
			return
		end
		queueLog(ownLogs, { time = DateTime.now().UnixTimestampMillis, level = LEVELS[messageType] or "info", text = message })
	end)
end

-- Which DataModel this is: the edit one, or a play test's server or client
local function logContext()
	if RunService:IsEdit() then
		return "edit", nil
	end
	-- In Run mode the server's DataModel is the only one, and may say it is a client too
	if RunService:IsServer() then
		return "server", nil
	end
	local player = game:GetService("Players").LocalPlayer
	return "client", if player then player.Name else nil
end

-- Says in `queue` that lines are missing from its start, if some are
local function sayDropped(queue)
	if queue.dropped > 0 then
		local text = `{PREFIX} {queue.dropped} lines were said too fast to be kept, before this`
		table.insert(queue.entries, 1, { time = queue.entries[1].time, level = "warn", text = text })
		queue.dropped = 0
	end
end

-- Sends what waits in `queue` as what `context` (and `player`) said; false when the
-- server is not there
local function flushLogs(port, queue, context, player)
	while #queue.entries > 0 do
		sayDropped(queue)
		local count, size = 0, 0
		for _, entry in queue.entries do
			size += #entry.text + 100
			if count > 0 and size > PART_SIZE then
				break
			end
			count += 1
		end
		local entries = table.move(queue.entries, 1, count, 1, {})
		queue.entries = table.move(queue.entries, count + 1, #queue.entries, 1, {})
		local ok = pcall(request, port, "POST", `/api/logs?place={game.PlaceId}`, HttpService:JSONEncode({
			context = context,
			player = player,
			entries = entries,
		}))
		if not ok then
			-- Back in front of what came while it was sent, for the next try
			queue.entries = table.move(queue.entries, 1, #queue.entries, #entries + 1, entries)
			trimLogs(queue)
			return false
		end
	end
	return true
end

-- Sends what this DataModel said; false when the server is not there
local function sendLogs(port)
	return flushLogs(port, ownLogs, logContext())
end

-- Which place this is, and the project it syncs with while it does (edit only)
local place = tostring(game.PlaceId)
local active -- { port, name }, while syncing

--------------------------------------------------------------------------------
-- Scripts `tilua-sync run` sends
--------------------------------------------------------------------------------

-- The ModuleScript a script is put in, for as long as it takes to require it: in
-- ServerStorage, or in a play test's client (which has none) in ReplicatedStorage,
-- where only that client sees it
local RUN_MODULE = "tilua-cli"
local RUN_PARENT = if not IN_EDIT and not RunService:IsServer() then "ReplicatedStorage" else "ServerStorage"
-- Output is not cut to be short: the command saves what is long to a file. These only
-- keep a value no one could read (a table shared everywhere in itself) from stopping
-- Studio, and what they leave out is said where it is
local MAX_DEPTH = 64
local MAX_VALUES = 200000

local function formatNumber(n)
	if n ~= n then
		return "nan"
	elseif n == math.huge then
		return "inf"
	elseif n == -math.huge then
		return "-inf"
	end
	return tostring(n)
end

local ESCAPES = { ["\\"] = "\\\\", ['"'] = '\\"', ["\n"] = "\\n", ["\r"] = "\\r", ["\t"] = "\\t" }
local function quote(text)
	return '"' .. (string.gsub(text, '[\\"\n\r\t]', ESCAPES)) .. '"'
end

local function rgb(color)
	return { color.R, color.G, color.B }
end

local function xyz(vector)
	return { vector.X, vector.Y, vector.Z }
end

-- What a Roblox value is made of, by its type: `Vector3 {1, 2, 3}`
local COMPONENTS = {
	Vector3 = xyz,
	Vector3int16 = xyz,
	Vector2 = function(v)
		return { v.X, v.Y }
	end,
	Vector2int16 = function(v)
		return { v.X, v.Y }
	end,
	CFrame = function(v)
		return { v:GetComponents() }
	end,
	Color3 = rgb,
	BrickColor = function(v)
		return { v.Name }
	end,
	UDim = function(v)
		return { v.Scale, v.Offset }
	end,
	UDim2 = function(v)
		return { v.X.Scale, v.X.Offset, v.Y.Scale, v.Y.Offset }
	end,
	Rect = function(v)
		return { v.Min.X, v.Min.Y, v.Max.X, v.Max.Y }
	end,
	NumberRange = function(v)
		return { v.Min, v.Max }
	end,
	NumberSequenceKeypoint = function(k)
		return { k.Time, k.Value, k.Envelope }
	end,
	ColorSequenceKeypoint = function(k)
		return { k.Time, rgb(k.Value) }
	end,
	NumberSequence = function(v)
		local points = {}
		for _, k in v.Keypoints do
			table.insert(points, { k.Time, k.Value, k.Envelope })
		end
		return points
	end,
	ColorSequence = function(v)
		local points = {}
		for _, k in v.Keypoints do
			table.insert(points, { k.Time, rgb(k.Value) })
		end
		return points
	end,
	Ray = function(v)
		return { xyz(v.Origin), xyz(v.Direction) }
	end,
	Region3 = function(v)
		return { xyz(v.CFrame.Position), xyz(v.Size) }
	end,
	Font = function(v)
		return { v.Family, v.Weight.Name, v.Style.Name }
	end,
	PhysicalProperties = function(v)
		return { v.Density, v.Friction, v.Elasticity, v.FrictionWeight, v.ElasticityWeight }
	end,
	DateTime = function(v)
		return { v:ToIsoDate() }
	end,
	TweenInfo = function(v)
		return { v.Time, v.EasingStyle.Name, v.EasingDirection.Name, v.RepeatCount, v.Reverses, v.DelayTime }
	end,
	buffer = function(v)
		return { buffer.len(v) }
	end,
}

-- The components of `value`, or nil when it is not a value of a type above
local function componentsOf(value)
	local read = COMPONENTS[typeof(value)]
	if not read then
		return nil
	end
	local ok, components = pcall(read, value)
	return if ok then components else nil
end

local function componentsText(list)
	local parts = table.create(#list)
	for i, part in list do
		if type(part) == "table" then
			parts[i] = componentsText(part)
		elseif type(part) == "number" then
			parts[i] = formatNumber(part)
		elseif type(part) == "string" then
			parts[i] = quote(part)
		else
			parts[i] = tostring(part)
		end
	end
	return "{" .. table.concat(parts, ", ") .. "}"
end

local function componentsData(list)
	local data = table.create(#list)
	for i, part in list do
		if type(part) == "table" then
			data[i] = componentsData(part)
		elseif type(part) == "number" and (part ~= part or part == math.huge or part == -math.huge) then
			data[i] = formatNumber(part)
		else
			data[i] = part
		end
	end
	return data
end

local function isArray(value)
	local count = 0
	for _ in value do
		count += 1
	end
	return count > 0 and count == #value
end

local function isName(key)
	return type(key) == "string" and string.match(key, "^[%a_][%w_]*$") ~= nil
end

local function instancePath(instance)
	local ok, path = pcall(instance.GetFullName, instance)
	return if ok then path else instance.Name
end

-- `value` as text: what `print` shows of it, and what a script returned
local function inspect(value, depth, seen)
	depth = depth or 0
	seen = seen or { count = 0 }
	seen.count += 1
	local kind = typeof(value)
	if kind == "nil" or kind == "boolean" then
		return tostring(value)
	elseif kind == "number" then
		return formatNumber(value)
	elseif kind == "string" then
		return quote(value)
	elseif kind == "Instance" then
		return `{value.ClassName} {instancePath(value)}`
	elseif kind == "EnumItem" then
		return tostring(value)
	elseif kind == "Enum" then
		return `Enum.{value}`
	elseif kind == "table" then
		if seen[value] then
			return "<cycle>"
		end
		if depth >= MAX_DEPTH then
			return `\{<deeper than {MAX_DEPTH} tables, not shown>}`
		end
		seen[value] = true
		local parts = {}
		if isArray(value) then
			for i, item in value do
				if seen.count > MAX_VALUES then
					table.insert(parts, `<{#value - i + 1} more, not shown>`)
					break
				end
				table.insert(parts, inspect(item, depth + 1, seen))
			end
		else
			local entries = {}
			for key, item in value do
				local shown = if isName(key) then key else `[{inspect(key, depth + 1, seen)}]`
				table.insert(entries, { shown, item })
			end
			table.sort(entries, function(a, b)
				return a[1] < b[1]
			end)
			for i, entry in entries do
				if seen.count > MAX_VALUES then
					table.insert(parts, `<{#entries - i + 1} more, not shown>`)
					break
				end
				table.insert(parts, `{entry[1]} = {inspect(entry[2], depth + 1, seen)}`)
			end
		end
		seen[value] = nil
		return "{" .. table.concat(parts, ", ") .. "}"
	end
	local components = componentsOf(value)
	if components then
		return `{kind} {componentsText(components)}`
	end
	return tostring(value)
end

-- `value` as JSON can hold it: nil as `{ "$type": "nil" }`, and a Roblox value
-- as `{ "$type": "Vector3", "value": [1, 2, 3] }`
local function toData(value, depth, seen)
	seen.count += 1
	local kind = typeof(value)
	if kind == "nil" then
		return { ["$type"] = "nil" }
	elseif kind == "boolean" then
		return value
	elseif kind == "number" then
		if value ~= value or value == math.huge or value == -math.huge then
			return { ["$type"] = "number", value = formatNumber(value) }
		end
		return value
	elseif kind == "string" then
		if utf8.len(value) == nil then
			return { ["$type"] = "bytes", value = string.format("%q", value) }
		end
		return value
	elseif kind == "Instance" then
		return { ["$type"] = "Instance", className = value.ClassName, path = instancePath(value) }
	elseif kind == "EnumItem" then
		return { ["$type"] = "EnumItem", value = tostring(value) }
	elseif kind == "Enum" then
		return { ["$type"] = "Enum", value = `Enum.{value}` }
	elseif kind == "table" then
		if seen[value] then
			return { ["$type"] = "cycle" }
		end
		if depth >= MAX_DEPTH then
			return { ["$type"] = "table", value = `<deeper than {MAX_DEPTH} tables, not shown>` }
		end
		seen[value] = true
		local data = {}
		if isArray(value) then
			for i, item in value do
				if seen.count > MAX_VALUES then
					data[i] = { ["$type"] = "more", value = #value - i + 1 }
					break
				end
				data[i] = toData(item, depth + 1, seen)
			end
		else
			local left = 0
			for key, item in value do
				if seen.count > MAX_VALUES then
					left += 1
					continue
				end
				data[if type(key) == "string" then key else inspect(key)] = toData(item, depth + 1, seen)
			end
			if left > 0 then
				data["$more"] = left
			end
		end
		seen[value] = nil
		return data
	end
	local components = componentsOf(value)
	if components then
		return { ["$type"] = kind, value = componentsData(components) }
	end
	return { ["$type"] = kind, value = tostring(value) }
end

local function escapePattern(text)
	return (string.gsub(text, "%p", "%%%0"))
end

--------------------------------------------------------------------------------
-- What a run leaves behind: what it changed in the place, and nothing else
--------------------------------------------------------------------------------

-- What hands out instances or signals: wrapped as an instance is. Every other
-- value (a Vector3, an EnumItem) is the same in and out, and goes as it is
local OBJECTS = { Instance = true, RaycastResult = true, RaycastParams = true, OverlapParams = true }

-- Methods whose effect outlives the call, and how each is taken back
local function unbinding(method)
	return function(real, name)
		return function()
			real[method](real, name)
		end
	end
end
local UNDONE_BY = {
	BindToRenderStep = unbinding("UnbindFromRenderStep"),
	BindAction = unbinding("UnbindAction"),
	BindActionAtPriority = unbinding("UnbindAction"),
}

-- Where an error raised in this file says it was, to take off one it passes on
local OWN_SOURCE = debug.info(1, "s")

-- A run's view of the game. Everything it reaches is reached through here: an
-- instance is a stand-in for it, which notes each connection made to its
-- signals, and each thread the run starts is noted too. When the run ends
-- (`finish`) the connections are disconnected and the threads cancelled, and
-- a function of the run that something still calls does nothing: nothing it
-- set going keeps going. What it did to the place stays, as one undo step
local function newSandbox()
	local sandbox = { ended = false }
	local connections, threads, undo = {}, {}, {}
	-- Threads running a function of the run that something outside called
	local live = {}
	-- Each instance's stand-in, and each stand-in's instance
	local proxies = setmetatable({}, { __mode = "v" })
	local reals = setmetatable({}, { __mode = "k" })
	-- Each function of the run as what is handed out, and what came in as the run's
	local outward = setmetatable({}, { __mode = "k" })
	local inward = setmetatable({}, { __mode = "k" })

	local wrap, unwrap

	local function clean(message)
		if type(message) == "string" and OWN_SOURCE then
			return (string.gsub(message, "^" .. escapePattern(OWN_SOURCE) .. ":%d+: ", ""))
		end
		return message
	end

	local function wrapRange(values, from)
		for i = from, values.n do
			values[i] = wrap(values[i])
		end
		return table.unpack(values, from, values.n)
	end

	local function unwrapRange(values, from)
		for i = from, values.n do
			values[i] = unwrap(values[i])
		end
		return table.unpack(values, from, values.n)
	end

	-- A function of the run, as something outside calls it
	local function toOutside(fn)
		local found = outward[fn]
		if found then
			return found
		end
		local outside = function(...)
			if sandbox.ended then
				return
			end
			local thread = coroutine.running()
			local mine = not live[thread]
			if mine then
				live[thread] = true
			end
			local results = table.pack(fn(wrapRange(table.pack(...), 1)))
			if mine then
				live[thread] = nil
			end
			return unwrapRange(results, 1)
		end
		outward[fn] = outside
		inward[outside] = fn
		return outside
	end

	-- A function from outside, as the run calls it
	local function fromOutside(fn)
		local found = inward[fn]
		if found then
			return found
		end
		local inside = function(...)
			return wrapRange(table.pack(fn(unwrapRange(table.pack(...), 1))), 1)
		end
		inward[fn] = inside
		outward[inside] = fn
		return inside
	end

	-- A table from outside that the run shares rather than copies — what a module of
	-- the game returns: a stand-in that reads and writes the table itself, so the
	-- run sees what the game sees, and the game what the run changes. What comes out
	-- of it is shared the same way; what goes in is as the game has it
	local liveProxies = setmetatable({}, { __mode = "k" })
	local liveMeta = {}
	local live, liveFunction
	local function liveRange(values, from)
		for i = from, values.n do
			values[i] = live(values[i])
		end
		return table.unpack(values, from, values.n)
	end
	local function isLive(value)
		return type(value) == "table" and getmetatable(value) == liveMeta
	end
	function live(value)
		local kind = type(value)
		if kind == "table" and reals[value] == nil then
			local found = liveProxies[value]
			if found == nil then
				found = setmetatable({}, liveMeta)
				liveProxies[value] = found
				reals[found] = value
			end
			return found
		elseif kind == "function" then
			return liveFunction(value)
		end
		return wrap(value)
	end
	local liveFunctions = setmetatable({}, { __mode = "k" })
	function liveFunction(fn)
		local found = liveFunctions[fn] or inward[fn]
		if found then
			return found
		end
		found = function(...)
			return liveRange(table.pack(fn(unwrapRange(table.pack(...), 1))), 1)
		end
		liveFunctions[fn] = found
		outward[found] = fn
		return found
	end
	-- Reads go through the table's own metatable, as the game's do
	liveMeta.__index = function(proxy, key)
		return live(reals[proxy][unwrap(key)])
	end
	liveMeta.__newindex = function(proxy, key, value)
		reals[proxy][unwrap(key)] = unwrap(value)
	end
	liveMeta.__len = function(proxy)
		return #reals[proxy]
	end
	liveMeta.__call = function(proxy, ...)
		return liveFunction(reals[proxy])(...)
	end
	liveMeta.__tostring = function(proxy)
		return tostring(reals[proxy])
	end
	liveMeta.__iter = function(proxy)
		local real, key = reals[proxy], nil
		return function()
			local value
			key, value = next(real, key)
			if key == nil then
				return nil
			end
			return live(key), live(value)
		end
	end
	sandbox.live = live

	-- A table either way: the same table when nothing in it changes, a copy when something does
	local function needs(t, change, visiting)
		if visiting[t] then
			return false
		end
		visiting[t] = true
		for key, value in t do
			if change(key) ~= key or change(value) ~= value then
				return true
			end
			if (type(key) == "table" and reals[key] == nil and needs(key, change, visiting))
				or (type(value) == "table" and reals[value] == nil and needs(value, change, visiting))
			then
				return true
			end
		end
		return false
	end
	local function copied(t, change, copies)
		if copies[t] then
			return copies[t]
		end
		local copy = {}
		copies[t] = copy
		for key, value in t do
			local k = if type(key) == "table" and reals[key] == nil then copied(key, change, copies) else change(key)
			local v = if type(value) == "table" and reals[value] == nil then copied(value, change, copies) else change(value)
			copy[k] = v
		end
		return copy
	end

	local methods = setmetatable({}, { __mode = "k" })
	local function method(fn, name)
		local found = methods[fn]
		if found then
			return found
		end
		found = function(self, ...)
			local real = reals[self]
			if real == nil then
				real = self
			end
			local results = table.pack(pcall(fn, real, unwrapRange(table.pack(...), 1)))
			if not results[1] then
				error(clean(results[2]), 2)
			end
			local undone = UNDONE_BY[name]
			if undone then
				table.insert(undo, undone(real, (...)))
			end
			return wrapRange(results, 2)
		end
		methods[fn] = found
		return found
	end

	local objectMeta = {
		__index = function(proxy, key)
			local real = reals[proxy]
			local ok, value = pcall(function()
				return real[key]
			end)
			if not ok then
				error(clean(value), 2)
			end
			if type(value) == "function" then
				return method(value, key)
			end
			return wrap(value)
		end,
		__newindex = function(proxy, key, value)
			local real = reals[proxy]
			local ok, problem = pcall(function()
				real[key] = unwrap(value)
			end)
			if not ok then
				error(clean(problem), 2)
			end
		end,
		__tostring = function(proxy)
			return tostring(reals[proxy])
		end,
		__metatable = "The metatable is locked",
	}

	local function connector(kind)
		return function(self, fn)
			if type(fn) ~= "function" then
				error("Attempt to connect failed: Passed value is not a function", 2)
			end
			local real = reals[self]
			local connection = real[kind](real, toOutside(fn))
			table.insert(connections, connection)
			return connection
		end
	end
	local signalMethods = {
		Connect = connector("Connect"),
		Once = connector("Once"),
		ConnectParallel = connector("ConnectParallel"),
		Wait = function(self)
			return wrapRange(table.pack(reals[self]:Wait()), 1)
		end,
	}
	signalMethods.connect = signalMethods.Connect
	signalMethods.wait = signalMethods.Wait
	local signalMeta = {
		__index = function(proxy, key)
			return signalMethods[key] or reals[proxy][key]
		end,
		__tostring = function(proxy)
			return tostring(reals[proxy])
		end,
		__metatable = "The metatable is locked",
	}

	-- From outside, as the run sees it
	function wrap(value)
		local kind = typeof(value)
		if OBJECTS[kind] or kind == "RBXScriptSignal" then
			local proxy = proxies[value]
			if proxy == nil then
				proxy = setmetatable({}, if kind == "RBXScriptSignal" then signalMeta else objectMeta)
				proxies[value] = proxy
				reals[proxy] = value
			end
			return proxy
		elseif kind == "function" then
			return fromOutside(value)
		elseif kind == "table" and reals[value] == nil then
			local change = function(item)
				local itemKind = typeof(item)
				return if OBJECTS[itemKind] or itemKind == "RBXScriptSignal" then wrap(item) else item
			end
			return if needs(value, change, {}) then copied(value, change, {}) else value
		end
		return value
	end

	-- From the run, as what is outside it takes it
	function unwrap(value)
		local real = reals[value]
		if real ~= nil then
			return real
		end
		local kind = type(value)
		if kind == "function" then
			return toOutside(value)
		elseif kind == "table" then
			local change = function(item)
				local itemReal = reals[item]
				return if itemReal ~= nil then itemReal else item
			end
			return if needs(value, change, {}) then copied(value, change, {}) else value
		end
		return value
	end

	local function track(thread)
		table.insert(threads, thread)
		return thread
	end
	local trackedTask = setmetatable({
		spawn = function(f, ...)
			return track(task.spawn(f, ...))
		end,
		defer = function(f, ...)
			return track(task.defer(f, ...))
		end,
		delay = function(seconds, f, ...)
			return track(task.delay(seconds, f, ...))
		end,
	}, { __index = task })
	local trackedCoroutine = setmetatable({
		create = function(f)
			return track(coroutine.create(f))
		end,
		wrap = function(f)
			local thread = track(coroutine.create(f))
			return function(...)
				local results = table.pack(coroutine.resume(thread, ...))
				if not results[1] then
					error(results[2], 2)
				end
				return table.unpack(results, 2, results.n)
			end
		end,
	}, { __index = coroutine })

	-- What the run's code sees as its globals: the game through stand-ins,
	-- threads that are noted, and `_G` and `shared` of its own
	sandbox.env = setmetatable({
		game = wrap(game),
		workspace = wrap(workspace),
		Workspace = wrap(workspace),
		Instance = {
			new = function(className, parent)
				return wrap(Instance.new(className, unwrap(parent)))
			end,
			fromExisting = function(instance)
				return wrap(Instance.fromExisting(unwrap(instance)))
			end,
		},
		settings = function()
			return wrap(settings())
		end,
		UserSettings = function()
			return wrap(UserSettings())
		end,
		typeof = function(value)
			local real = reals[value]
			return typeof(if real ~= nil then real else value)
		end,
		type = function(value)
			return if reals[value] ~= nil and not isLive(value) then "userdata" else type(value)
		end,
		-- A table shared with the game (`live`) iterated, measured and changed as the table itself
		pairs = function(t)
			if isLive(t) then
				return liveMeta.__iter(t)
			end
			return pairs(t)
		end,
		ipairs = function(t)
			if isLive(t) then
				local real, i = reals[t], 0
				return function()
					i += 1
					local value = real[i]
					if value == nil then
						return nil
					end
					return i, live(value)
				end
			end
			return ipairs(t)
		end,
		next = function(t, key)
			if isLive(t) then
				local found, value = next(reals[t], unwrap(key))
				if found == nil then
					return nil
				end
				return live(found), live(value)
			end
			return next(t, key)
		end,
		rawget = function(t, key)
			if isLive(t) then
				return live(rawget(reals[t], unwrap(key)))
			end
			return rawget(t, key)
		end,
		rawset = function(t, key, value)
			if isLive(t) then
				rawset(reals[t], unwrap(key), unwrap(value))
				return t
			end
			return rawset(t, key, value)
		end,
		rawlen = function(t)
			return rawlen(if isLive(t) then reals[t] else t)
		end,
		getmetatable = function(t)
			if isLive(t) then
				return live(getmetatable(reals[t]))
			end
			return getmetatable(t)
		end,
		table = setmetatable({}, {
			__index = function(_, name)
				local fn = table[name]
				if type(fn) ~= "function" then
					return fn
				end
				return function(t, ...)
					if isLive(t) then
						return liveRange(table.pack(fn(reals[t], unwrapRange(table.pack(...), 1))), 1)
					end
					return fn(t, ...)
				end
			end,
		}),
		task = trackedTask,
		coroutine = trackedCoroutine,
		spawn = function(f, ...)
			return trackedTask.defer(f, ...)
		end,
		delay = function(seconds, f, ...)
			return trackedTask.delay(seconds, f, ...)
		end,
		_G = {},
		shared = {},
	}, {
		-- The rest is what the code would see without it: an instance there, too, as a stand-in
		__index = function(_, key)
			local value = (sandbox.base or getfenv(0))[key]
			local kind = typeof(value)
			return if OBJECTS[kind] or kind == "RBXScriptSignal" then wrap(value) else value
		end,
	})
	sandbox.wrap = wrap
	sandbox.unwrap = unwrap

	-- Everything the run set going, stopped
	function sandbox.finish()
		sandbox.ended = true
		for _, connection in connections do
			pcall(function()
				connection:Disconnect()
			end)
		end
		for _, take in undo do
			pcall(take)
		end
		local current = coroutine.running()
		for _, thread in threads do
			if thread ~= current then
				pcall(task.cancel, thread)
			end
		end
		for thread in live do
			if thread ~= current then
				pcall(task.cancel, thread)
			end
		end
	end

	return sandbox
end

-- How many ModuleScripts runs have made, so each has a name of its own
local made = 0

-- Source that returns a function of `params` running `source`. Line 1 stays
-- line 1: what goes around it is on that line. A module's `export type` is
-- only the module's own, and not written in a function: there it is a `type`
local function wrapped(params, source)
	local body = string.gsub(source, "\n([ \t]*)export([ \t]+type[ \t])", "\n%1%2")
	body = string.gsub(body, "^([ \t]*)export([ \t]+type[ \t])", "%1%2")
	return `return function({params}) ` .. body .. "\nend"
end

local function newModule(name, source)
	local module = Instance.new("ModuleScript")
	module.Name = name
	module.Source = source
	module.Parent = game:GetService(RUN_PARENT)
	return module
end
-- The runner in a play test's game may not set Source: it has the plugin make each module
local makeModule = newModule

-- `source` in a ModuleScript in RUN_PARENT, required and taken out again: the
-- function it returns, the module's name in errors, and why it did not load
local function loadModule(name, source)
	made += 1
	local module = makeModule(name, source)
	local chunk = module:GetFullName()
	-- `require` says only that the module failed to load: what failed is in the output
	local loadErrors = {}
	local listening = game:GetService("LogService").MessageOut:Connect(function(message, messageType)
		if messageType == Enum.MessageType.MessageError and string.find(message, chunk .. ":", 1, true) then
			table.insert(loadErrors, message)
		end
	end)
	local loaded, value = pcall(require, module)
	module:Destroy()
	if not loaded and #loadErrors == 0 then
		task.wait()
	end
	listening:Disconnect()
	if not loaded then
		return nil, chunk, loadErrors[1] or tostring(value)
	end
	if type(value) ~= "function" then
		return nil, chunk, `{chunk} did not load as a function`
	end
	return value, chunk
end

-- What `require("./name")` names, from the module `from`: `./` its folder,
-- `../` the one above, `@self/` the module itself, `@game/` the DataModel
local function resolveRequire(path, from)
	local parts = string.split(path, "/")
	local at
	local first = parts[1]
	if first == "@game" then
		at = game
	elseif from == nil then
		error(`require("{path}"): a script run by tilua-sync requires by @game/, or by instance`, 3)
	elseif first == "@self" then
		at = from
	elseif first == "." then
		at = from.Parent
	elseif first == ".." then
		at = from.Parent and from.Parent.Parent
	else
		error(`require("{path}"): a path starts with ./, ../, @self/ or @game/`, 3)
	end
	for i = 2, #parts do
		local part = parts[i]
		if at == nil then
			break
		elseif part == ".." then
			at = at.Parent
		elseif part ~= "" and part ~= "." then
			local child = at:FindFirstChild(part)
			if child == nil then
				error(`require("{path}"): {at:GetFullName()} has no {part}`, 3)
			end
			at = child
		end
	end
	if at == nil then
		error(`require("{path}"): it goes above the DataModel`, 3)
	end
	return at
end

-- Runs one script, and answers what it printed, returned or raised
local function runJob(job)
	local output = {}
	local sandbox = newSandbox()
	local function record(kind)
		return function(...)
			local parts = table.pack(...)
			for i = 1, parts.n do
				local part = sandbox.unwrap(parts[i])
				parts[i] = if type(part) == "string" then part else inspect(part)
			end
			table.insert(output, { kind = kind, text = table.concat(parts, " ", 1, parts.n) })
		end
	end
	local print, warn = record("print"), record("warn")
	local function failed(message, traceback)
		sandbox.finish()
		return { ok = false, output = output, values = {}, texts = {}, error = { message = message, traceback = traceback or "" } }
	end
	local helpers = {
		-- The game's VM has no plugin object
		plugin = if RUNNER then nil else sandbox.wrap(plugin),
		inspect = function(value)
			return inspect(sandbox.unwrap(value))
		end,
		selection = function()
			return sandbox.wrap(game:GetService("Selection"):Get())
		end,
	}

	-- Each module made for the run, by its name in errors, and the name it is given
	-- instead: the script's own (a bundle names its own lines), and each module's
	-- copy as the module it copies
	local renames = {}
	local function rename(text)
		for _, pair in renames do
			text = string.gsub(text, escapePattern(pair[1] .. ":"), (string.gsub(pair[2], "%%", "%%%%")) .. ":")
		end
		return text
	end
	local function traceOf(trace)
		if type(trace) ~= "string" then
			return ""
		end
		local lines = {}
		for _, line in string.split(trace, "\n") do
			for _, pair in renames do
				if string.find(line, pair[1] .. ":", 1, true) then
					table.insert(lines, rename(line))
					break
				end
			end
		end
		return table.concat(lines, "\n")
	end

	-- `require`, shadowed: in the edit DataModel a module is copied, run and
	-- taken out again, so Roblox's cache of modules keeps nothing, and the run
	-- reads each as it is now. Within one run a module is run once, as `require` does. The copy
	-- gets the module as `script`, so what it finds by `script` is what the
	-- module would find
	local kept, loading = {}, {}
	local function requireFrom(from)
		return function(target)
			target = sandbox.unwrap(target)
			if type(target) == "string" then
				target = resolveRequire(target, from)
			end
			if typeof(target) ~= "Instance" or not target:IsA("ModuleScript") then
				return require(target)
			end
			-- In a play test this runs in the game's VM (RUNNER): the module is the
			-- game's, cached with its scripts', and what it returns shared
			if not IN_EDIT then
				return sandbox.live(require(target))
			end
			local done = kept[target]
			if done then
				return done[1]
			end
			if loading[target] then
				error(`{target:GetFullName()} requires itself, through what it requires`, 2)
			end
			loading[target] = true
			local run, chunk, problem = loadModule(`{RUN_MODULE}-{made + 1}`, wrapped("require, script, print, warn", target.Source))
			table.insert(renames, { chunk, target:GetFullName() })
			if not run then
				error(rename(problem), 0)
			end
			setfenv(run, sandbox.env)
			local returned = table.pack(run(requireFrom(target), sandbox.wrap(target), print, warn))
			loading[target] = nil
			if returned.n ~= 1 then
				error(`{target:GetFullName()}: a module returns one value, and this returned {returned.n}`, 2)
			end
			kept[target] = { returned[1] }
			return returned[1]
		end
	end

	local entry, chunk, problem = loadModule(RUN_MODULE, wrapped("print, warn, T, require, ...", job.source))
	if not job.mapped then
		table.insert(renames, { chunk, job.name })
	end
	if not entry then
		return failed(rename(problem))
	end
	-- What it sees as its globals: the game through the sandbox
	sandbox.base = getfenv(entry)
	setfenv(entry, sandbox.env)

	local done, result = false, nil
	local function handler(raised)
		raised = sandbox.unwrap(raised)
		local message = if type(raised) == "string" then raised else inspect(raised)
		return { message = message, traceback = debug.traceback("", 2) }
	end
	local args = job.args or {}
	local worker = task.spawn(function()
		result = table.pack(xpcall(entry, handler, print, warn, helpers, requireFrom(nil), table.unpack(args)))
		done = true
	end)
	local timeout = job.timeout or 30
	local deadline = os.clock() + timeout
	while not done and os.clock() < deadline do
		task.wait()
	end
	if not done then
		pcall(task.cancel, worker)
		return failed(`{job.name}: timed out after {timeout} seconds`)
	end
	if not result[1] then
		local raised = result[2]
		-- A bundle's message has its traceback in it, in the project's lines
		return failed(rename(raised.message), if job.mapped then "" else traceOf(raised.traceback))
	end
	local values, texts = {}, {}
	for i = 2, result.n do
		local value = sandbox.unwrap(result[i])
		table.insert(values, toData(value, 0, { count = 0 }))
		table.insert(texts, if type(value) == "string" then value else inspect(value))
	end
	sandbox.finish()
	return { ok = true, output = output, values = values, texts = texts }
end

local function failedResult(message)
	return { ok = false, output = {}, values = {}, texts = {}, error = { message = message, traceback = "" } }
end

--------------------------------------------------------------------------------
-- In the game's own VM: how a play test runs a script
--------------------------------------------------------------------------------

-- A plugin runs in a Luau VM of its own, with its own cache of modules, and no
-- table or function goes from one VM to another ("Attempt to load a function from a
-- different Lua VM"): a module the plugin required would be a second copy, not the
-- one the game's scripts have. So in a play test the plugin puts this file in the
-- game as a ModuleScript, under a Script (a LocalScript in a client) that requires
-- it, and hands each job to it by a BindableFunction, which copies plain data across.
-- A game script may not set Source: it asks the plugin, by another, for each module
local HOST = "TiluaSyncRun"
local HOST_SOURCE = [[
local runner = require(script:WaitForChild("Runner"))
local make = script:WaitForChild("Make")
script:WaitForChild("Run").OnInvoke = function(job)
	return runner(job, make)
end
script:SetAttribute("Ready", true)
]]
-- How long the runner may take to start
local HOST_TIMEOUT = 10

if RUNNER then
	-- What the job did, as JSON: the plugin sends it on as it is
	return function(job, make)
		makeModule = function(name, source)
			return make:Invoke(name, source)
		end
		local ran, result = pcall(runJob, job)
		if not ran then
			result = failedResult(tostring(result))
		end
		local encoded, body = pcall(HttpService.JSONEncode, HttpService, result)
		if not encoded then
			body = HttpService:JSONEncode(failedResult(`what it did could not be sent: {body}`))
		end
		return body
	end
end

-- The runner's Script in this play test's DataModel, made the first time it is needed
local host
local function gameHost()
	if host and host.Parent then
		return host
	end
	local made, container
	if RunService:IsServer() then
		made, container = Instance.new("Script"), game:GetService("ServerScriptService")
	else
		made, container = Instance.new("LocalScript"), game:GetService("Players").LocalPlayer:WaitForChild("PlayerScripts")
	end
	made.Name = HOST
	made.Archivable = false
	made.Source = HOST_SOURCE
	local runner = Instance.new("ModuleScript")
	runner.Name = "Runner"
	runner.Source = script.Source
	runner.Parent = made
	local run = Instance.new("BindableFunction")
	run.Name = "Run"
	run.Parent = made
	local make = Instance.new("BindableFunction")
	make.Name = "Make"
	make.OnInvoke = newModule
	make.Parent = made
	made.Parent = container
	local deadline = os.clock() + HOST_TIMEOUT
	while not made:GetAttribute("Ready") do
		if os.clock() > deadline then
			made:Destroy()
			error(`the runner put in the game did not start in {HOST_TIMEOUT} seconds (see the output)`, 0)
		end
		task.wait()
	end
	host = made
	return made
end

local function runInGame(job)
	return HttpService:JSONDecode(gameHost().Run:Invoke(job))
end

-- Sends a result, or a part of a long one (`{ id, part, parts }`)
local function sendPiece(port, body, part)
	local query = if part then `&id={part.id}&part={part.part}&parts={part.parts}` else ""
	pcall(request, port, "POST", `/api/jobs/result?place={place}{query}`, body)
end

-- `port` is the server's, or in a play test's client (which may not send HTTP) what
-- hands the answer to the test's server, to send on
local function sendResult(port, job, result)
	local encoded, body = pcall(HttpService.JSONEncode, HttpService, { id = job.id, result = result })
	if not encoded then
		body = HttpService:JSONEncode({ id = job.id, result = failedResult(`what it did could not be sent: {body}`) })
	end
	local pieces = if type(body) == "string" then split(body, PART_SIZE) else { body }
	for i, piece in pieces do
		local part = if #pieces > 1 then { id = job.id, part = i, parts = #pieces } else nil
		if type(port) == "function" then
			pcall(port, piece, part)
		else
			sendPiece(port, piece, part)
		end
	end
end

-- What `tilua-sync play` and `stop` send: not a script, but something the plugin does
local function answerAction(port, job)
	local StudioTestService = game:GetService("StudioTestService")
	if job.action == "play" then
		-- It returns when the test ends, so it goes on by itself
		local method = if job.mode == "run" then "ExecuteRunModeAsync" else "ExecutePlayModeAsync"
		task.spawn(function()
			local ok, why = pcall(StudioTestService[method], StudioTestService, {})
			if not ok then
				warn(PREFIX, `the play test could not start: {why}`)
			end
		end)
		sendResult(port, job, { ok = true, output = {}, values = { method }, texts = { method } })
	elseif job.action == "stop" then
		-- Answered first: ending the test ends this DataModel, and the answer with it
		sendResult(port, job, { ok = true, output = {}, values = { "EndTest" }, texts = { "EndTest" } })
		task.defer(function()
			-- EndTest takes a value to hand back to whatever started the test: nil is refused
			local ok, why = pcall(StudioTestService.EndTest, StudioTestService, "tilua-sync stop")
			if not ok then
				warn(PREFIX, `EndTest could not end the play test: {why}`)
			end
			-- Still here: a test EndTest does not end (one Studio's own Play button
			-- started, say). Stopped as Studio's Stop button stops it
			task.wait(if ok then 2 else 0)
			local stopped, problem = pcall(RunService.Stop, RunService)
			if not stopped then
				warn(PREFIX, `could not end the play test: {problem}`)
			end
		end)
	else
		sendResult(port, job, failedResult(`the plugin does not know the action {job.action}`))
	end
end

-- Runs one script `tilua-sync run` sent, and sends back what it did
local function answerJob(port, job)
	if job.action then
		return answerAction(port, job)
	end
	print(PREFIX, `running {job.name}`)
	-- One undo step, for whatever the script changes. A script that sets a waypoint or
	-- records on its own may end this recording first: finishing it then raises
	local began, recording = pcall(ChangeHistoryService.TryBeginRecording, ChangeHistoryService, "tilua-sync run")
	local ran, result = pcall(if RunService:IsEdit() then runJob else runInGame, job)
	if began and recording then
		pcall(ChangeHistoryService.FinishRecording, ChangeHistoryService, recording, Enum.FinishRecordingOperation.Commit)
	end
	if not ran then
		result = failedResult(tostring(result))
	end
	sendResult(port, job, result)
end

-- The server has no route for scripts: it is from before `run`
local noJobs = false

-- Takes what `tilua-sync run` sends to this DataModel (`query` says which one it
-- is), for as long as `current()` says, and runs it; or has `handle` do what it does
-- with it instead
local function takeJobs(port, query, current, handle)
	handle = handle or answerJob
	while current() do
		local ok, answer = pcall(request, port, "GET", `/api/jobs?{query}`)
		if not ok then
			-- A server from before `run`: nothing to take
			if string.find(tostring(answer), "HTTP 404", 1, true) then
				noJobs = true
				return
			end
			task.wait(2)
		elseif current() then
			for _, job in (if type(answer) == "table" then answer.jobs else nil) or {} do
				-- Nothing a script does stops this loop: an error here would leave the place
				-- syncing, but taking no more scripts
				local handled, problem = pcall(handle, port, job)
				if not handled then
					warn(PREFIX, `could not run {job.name}: {problem}`)
					pcall(sendResult, port, job, failedResult(`the plugin could not run it: {problem}`))
				end
			end
		end
	end
end

-- A play test's server or client: nothing is synced there, but what it says goes to
-- the project the edit session is syncing with. A client may not send HTTP ("Http
-- requests can only be executed by game server"): its scripts, their answers and
-- what it says go through the test's server, by this RemoteEvent
local RELAY = "TiluaSyncRelay"
-- How long a client is waited for past a script's own timeout
local RELAY_GRACE = 5

if not RunService:IsEdit() and not RunService:IsServer() then
	task.spawn(function()
		local relay = game:GetService("ReplicatedStorage"):WaitForChild(RELAY, math.huge)
		local function send(body, part)
			relay:FireServer("result", body, part)
		end
		relay.OnClientEvent:Connect(function(kind, job)
			if kind ~= "job" or type(job) ~= "table" then
				return
			end
			task.spawn(function()
				local handled, problem = pcall(answerJob, send, job)
				if not handled then
					warn(PREFIX, `could not run {job.name}: {problem}`)
					pcall(sendResult, send, job, failedResult(`the plugin could not run it: {problem}`))
				end
			end)
		end)
		-- Scripts are sent to it as its player
		local Players = game:GetService("Players")
		while Players.LocalPlayer == nil do
			task.wait(0.1)
		end
		relay:FireServer("hello")
		while true do
			if #ownLogs.entries > 0 then
				sayDropped(ownLogs)
				local entries = ownLogs.entries
				ownLogs.entries = {}
				for from = 1, #entries, 500 do
					relay:FireServer("logs", table.move(entries, from, math.min(from + 499, #entries), 1, {}))
				end
			end
			task.wait(0.5)
		end
	end)
	return
end

if not RunService:IsEdit() then
	-- Why the last look found nothing, said once each: only when something answered or
	-- the request was blocked, as a play test with no `tilua-sync connect` is no problem
	local lastProblem
	local function findServer()
		local port, problem, refused = probe(function(info)
			if type(info.places) == "table" and table.find(info.places, place) then
				return nil
			end
			return `{info.name} is not connected to this place ({place}) in edit`
		end)
		if not port and not refused and problem ~= lastProblem then
			warn(PREFIX, `play test server could not connect: {problem}`)
		end
		lastProblem = problem
		return port
	end
	local port -- The server found, until it is lost
	-- Each client that said hello: what it said, still to send, and the script sent to it
	local clients = {}
	local relay = Instance.new("RemoteEvent")
	relay.Name = RELAY
	relay.Archivable = false

	-- Takes the scripts for `player`'s client, and hands them to it one at a time, as
	-- it would take them itself
	local function relayJobs(player, client)
		local query = `place={place}&context=client&player={HttpService:UrlEncode(player.Name)}`
		local function here()
			return clients[player] == client
		end
		while here() do
			local mine = port
			if mine and not noJobs then
				takeJobs(mine, query, function()
					return port == mine and here()
				end, function(to, job)
					client.waiting = job.id
					relay:FireClient(player, "job", job)
					local deadline = os.clock() + (tonumber(job.timeout) or 30) + RELAY_GRACE
					client.heard = 0
					-- One whose answer is coming in parts has as long again for each
					while client.waiting == job.id and here() and os.clock() < math.max(deadline, client.heard + RELAY_GRACE) do
						task.wait(0.05)
					end
					if not here() then
						sendResult(to, job, failedResult(`{player.Name} left the play test before it answered`))
					end
				end)
			end
			task.wait(0.5)
		end
	end

	relay.OnServerEvent:Connect(function(player, kind, value, part)
		local client = clients[player]
		if kind == "hello" then
			if client == nil then
				client = { logs = newLogQueue() }
				clients[player] = client
				task.spawn(relayJobs, player, client)
			end
		elseif client == nil then
			return
		elseif kind == "result" and type(part) == "table" then
			if part.id ~= nil and part.id == client.waiting and type(value) == "string" and tonumber(part.part) and tonumber(part.parts) then
				client.heard = os.clock()
				-- They come in order
				if part.part == part.parts then
					client.waiting = nil
				end
				if port then
					sendPiece(port, value, part)
				end
			end
		elseif kind == "result" then
			-- Only the answer to what it was sent
			local decoded, sent = pcall(HttpService.JSONDecode, HttpService, value)
			if decoded and type(sent) == "table" and sent.id ~= nil and sent.id == client.waiting then
				client.waiting = nil
				if port then
					pcall(request, port, "POST", `/api/jobs/result?place={place}`, value)
				end
			end
		elseif kind == "logs" and type(value) == "table" then
			for _, entry in value do
				if type(entry) == "table" then
					queueLog(client.logs, entry)
				end
			end
		end
	end)
	game:GetService("Players").PlayerRemoving:Connect(function(player)
		clients[player] = nil
	end)
	relay.Parent = game:GetService("ReplicatedStorage")

	task.spawn(function()
		local jobs
		while true do
			if not port then
				port = findServer()
				if port then
					print(PREFIX, `play test server connected on port {port}`)
				end
			end
			if port and not sendLogs(port) then
				warn(PREFIX, `play test server lost the connection on port {port}`)
				port = nil
			end
			if port then
				for player, client in clients do
					flushLogs(port, client.logs, "client", player.Name)
				end
			end
			-- Its own scripts are taken from the server found, until it is lost
			if port and not noJobs and (jobs == nil or coroutine.status(jobs) == "dead") then
				local mine = port
				jobs = task.spawn(takeJobs, port, `place={place}&context=server`, function()
					return port == mine
				end)
			end
			task.wait(if port then 0.5 else 2)
		end
	end)
	return
end

local HELD = "TiluaSyncHeld"

-- The services whose instances come back as types
local SERVICES = {
	"Workspace",
	"Lighting",
	"ReplicatedFirst",
	"ReplicatedStorage",
	"ServerScriptService",
	"ServerStorage",
	"StarterGui",
	"StarterPack",
	"StarterPlayer",
	"SoundService",
	"Teams",
}

-- Instances Studio needs, which a project cannot own
local KEEP = { Terrain = true, Camera = true }

local toolbar = plugin:CreateToolbar("tilua-sync")
local button = toolbar:CreateButton("tilua-sync", "Show or hide the tilua-sync window", "")
button.ClickableWhenViewportHidden = true

-- Properties that could not be set, each warned about once
local warned = {}
local function warnOnce(key, message)
	if not warned[key] then
		warned[key] = true
		warn(PREFIX, message)
	end
end

--------------------------------------------------------------------------------
-- Values: Rojo's explicit forms, and its implicit ones by the property's type
--------------------------------------------------------------------------------

local function identity(value)
	return value
end

local function numberSequence(value)
	local points = {}
	for _, point in value.keypoints do
		table.insert(points, NumberSequenceKeypoint.new(point.time, point.value, point.envelope or 0))
	end
	return NumberSequence.new(points)
end

local function colorSequence(value)
	local points = {}
	for _, point in value.keypoints do
		local c = point.color
		table.insert(points, ColorSequenceKeypoint.new(point.time, Color3.new(c[1], c[2], c[3])))
	end
	return ColorSequence.new(points)
end

local function cframe(value)
	if value.position then
		local p, o = value.position, value.orientation
		return CFrame.new(p[1], p[2], p[3], o[1][1], o[1][2], o[1][3], o[2][1], o[2][2], o[2][3], o[3][1], o[3][2], o[3][3])
	end
	if #value == 3 then
		return CFrame.new(value[1], value[2], value[3])
	end
	return CFrame.new(table.unpack(value))
end

local function font(value)
	return Font.new(
		value.family,
		value.weight and Enum.FontWeight[value.weight] or Enum.FontWeight.Regular,
		value.style and Enum.FontStyle[value.style] or Enum.FontStyle.Normal
	)
end

local function physicalProperties(value)
	if value == "Default" then
		return nil
	end
	return PhysicalProperties.new(
		value.density,
		value.friction,
		value.elasticity,
		value.frictionWeight,
		value.elasticityWeight
	)
end

local CONSTRUCTORS = {
	Bool = identity,
	String = identity,
	Float32 = identity,
	Float64 = identity,
	Int32 = identity,
	Int64 = identity,
	BinaryString = identity,
	SharedString = identity,
	Vector3 = function(v)
		return Vector3.new(v[1], v[2], v[3])
	end,
	Vector3int16 = function(v)
		return Vector3int16.new(v[1], v[2], v[3])
	end,
	Vector2 = function(v)
		return Vector2.new(v[1], v[2])
	end,
	Vector2int16 = function(v)
		return Vector2int16.new(v[1], v[2])
	end,
	Color3 = function(v)
		return Color3.new(v[1], v[2], v[3])
	end,
	Color3uint8 = function(v)
		return Color3.fromRGB(v[1], v[2], v[3])
	end,
	UDim = function(v)
		return UDim.new(v[1], v[2])
	end,
	UDim2 = function(v)
		return UDim2.new(v[1][1], v[1][2], v[2][1], v[2][2])
	end,
	CFrame = cframe,
	NumberRange = function(v)
		return NumberRange.new(v[1], v[2])
	end,
	Rect = function(v)
		return Rect.new(v[1][1], v[1][2], v[2][1], v[2][2])
	end,
	NumberSequence = numberSequence,
	ColorSequence = colorSequence,
	BrickColor = function(v)
		return BrickColor.new(v)
	end,
	Font = font,
	PhysicalProperties = physicalProperties,
	ContentId = identity,
	Content = identity,
}

local function enumItem(current, value)
	local enum = current.EnumType
	local item = if type(value) == "number" then enum:FromValue(value) else enum:FromName(value)
	if item == nil then
		error(`{enum} has no item {value}`)
	end
	return item
end

-- A Rojo value, for a property that holds `current` now
local function decode(value, current)
	if type(value) == "table" then
		local key, inner = next(value)
		if key ~= nil and next(value, key) == nil and type(key) == "string" then
			if key == "Enum" then
				return enumItem(current, inner)
			end
			local construct = CONSTRUCTORS[key]
			if construct then
				return construct(inner)
			end
		end
	end
	local kind = typeof(current)
	if kind == "EnumItem" then
		return enumItem(current, value)
	end
	local construct = CONSTRUCTORS[kind]
	if construct and type(value) == "table" then
		return construct(value)
	end
	if kind == "BrickColor" then
		return BrickColor.new(value)
	end
	return value
end

--------------------------------------------------------------------------------
-- Applying a node to an instance
--------------------------------------------------------------------------------

-- Assigning Source takes less than this; only UpdateSourceAsync takes more
local SOURCE_LIMIT = 200000

-- UpdateSourceAsync yields for about 0.1 s on a script in the game, so a build of
-- hundreds would be half in Studio for that long, and a play test started then would
-- have files of two builds. Assigning does not yield
local function setSource(instance, source)
	if instance.Source == source then
		return
	end
	if pcall(function()
		instance.Source = source
	end) then
		-- The tab of one that is open. By then a later sync may have set another
		task.spawn(pcall, function()
			if ScriptEditorService:FindScriptDocument(instance) then
				ScriptEditorService:UpdateSourceAsync(instance, function()
					return instance.Source
				end)
			end
		end)
		return
	end
	ScriptEditorService:UpdateSourceAsync(instance, function()
		return source
	end)
end

local function applyOwn(instance, node)
	for name, value in node.properties or {} do
		if name == "Source" then
			local ok, problem = pcall(setSource, instance, value)
			if not ok then
				warnOnce(instance.ClassName .. ".Source", `{instance:GetFullName()}: {problem}`)
			end
		elseif name == "__entries" then
			local ok, problem = pcall(function()
				instance:SetEntries(value)
			end)
			if not ok then
				warnOnce("entries", `{instance:GetFullName()}: {problem}`)
			end
		else
			local ok, problem = pcall(function()
				local current = instance[name]
				local decoded = decode(value, current)
				if current ~= decoded then
					instance[name] = decoded
				end
			end)
			if not ok then
				warnOnce(`{instance.ClassName}.{name}`, `{instance.ClassName}.{name} was not set: {problem}`)
			end
		end
	end
	for name, value in node.attributes or {} do
		local ok, problem = pcall(function()
			instance:SetAttribute(name, decode(value, instance:GetAttribute(name)))
		end)
		if not ok then
			warnOnce(`attribute {name}`, `attribute {name} was not set: {problem}`)
		end
	end
	if node.tags then
		for _, tag in node.tags do
			CollectionService:AddTag(instance, tag)
		end
	end
end

-- Which `.rbxm` each instance was made from, so one that did not change stays
local modelHashes = setmetatable({}, { __mode = "k" })

local function fromModel(node)
	local bytes = game:GetService("EncodingService"):Base64Decode(buffer.fromstring(node.model))
	local instances = game:GetService("SerializationService"):DeserializeInstancesAsync(bytes)
	if #instances ~= 1 then
		error(`{node.name}: a model file has to hold one instance, and this holds {#instances}`)
	end
	local instance = instances[1]
	instance.Name = node.name
	modelHashes[instance] = node.hash
	return instance
end

local reconcile

-- What takes a yield to make, by its node: made before anything in Studio changes, so
-- that the change itself does not yield (see `applyPatches`)
local staged = {}

local function isLong(node)
	local source = node.properties and node.properties.Source
	return type(source) == "string" and #source >= SOURCE_LIMIT
end

-- A script too long to assign: outside the game, UpdateSourceAsync takes it at once
local function longScript(node)
	local instance = Instance.new(node.className)
	instance.Name = node.name
	setSource(instance, node.properties.Source)
	return instance
end

-- One made for `node`, or made now
local function take(node, make)
	local instance = staged[node]
	staged[node] = nil
	return instance or make(node)
end

local function create(node)
	if node.model then
		return take(node, fromModel)
	end
	local instance
	if isLong(node) then
		instance = take(node, longScript)
	else
		instance = Instance.new(node.className)
		instance.Name = node.name
	end
	applyOwn(instance, node)
	for _, child in node.children or {} do
		local ok, made = pcall(create, child)
		if ok then
			made.Parent = instance
		else
			warnOnce(`create {child.className}`, `{child.name}: {made}`)
		end
	end
	return instance
end

local function findChild(parent, name, className)
	if parent == game then
		local ok, service = pcall(game.GetService, game, className)
		if ok and service then
			return service
		end
	end
	for _, child in parent:GetChildren() do
		if child.Name == name and child.ClassName == className then
			return child
		end
	end
	return nil
end

-- What the project owns: each instance with everything under it. Anything else is Studio's.
local ownedRoots = {}
local rootConnections = {}
local applying = false
local ownedDirty = false

local function isOwned(instance)
	for _, root in ownedRoots do
		if instance == root or instance:IsDescendantOf(root) then
			return true
		end
	end
	return false
end

local function collectRoots(instance, node)
	if not node.ignoreUnknown and instance ~= game then
		table.insert(ownedRoots, instance)
		return
	end
	for _, child in node.children or {} do
		local found = findChild(instance, child.name, child.className)
		if found then
			collectRoots(found, child)
		end
	end
end

local function collectOwned(node)
	table.clear(ownedRoots)
	collectRoots(game, node)
	for _, connection in rootConnections do
		connection:Disconnect()
	end
	table.clear(rootConnections)
	-- On the root itself: `game` does not hear of a move from one place in it to another
	for _, root in ownedRoots do
		table.insert(rootConnections, root.DescendantAdded:Connect(function()
			if active and not applying then
				ownedDirty = true
			end
		end))
	end
end

-- Where each instance outside what the project owns was last seen, to send it back there
local lastParent = setmetatable({}, { __mode = "k" })

local function rememberParents()
	for _, name in SERVICES do
		local service = game:FindService(name)
		if service then
			for _, instance in service:GetDescendants() do
				if not isOwned(instance) then
					lastParent[instance] = instance.Parent
				end
			end
		end
	end
end

-- Where what has no way back waits, until someone comes for it
local function heldFolder(create)
	local storage = game:GetService("ServerStorage")
	for _, child in storage:GetChildren() do
		if child.Name == HELD and child.ClassName == "Folder" then
			return child
		end
	end
	if not create then
		return nil
	end
	local folder = Instance.new("Folder")
	folder.Name = HELD
	folder.Parent = storage
	return folder
end

-- Studio put this where the project owns; a file gone from the project is another matter
local keepWhatGoes = false

local function discard(child)
	if not keepWhatGoes then
		pcall(child.Destroy, child)
		return
	end
	local from = lastParent[child]
	local ok = pcall(function()
		if from and from ~= child.Parent and from:IsDescendantOf(game) and not isOwned(from) then
			print(PREFIX, `returned {child.Name} to {from:GetFullName()}: the project owns where it was`)
			child.Parent = from
		else
			print(PREFIX, `held {child.Name} in ServerStorage.{HELD}: the project owns where it was`)
			child.Parent = heldFolder(true)
		end
	end)
	if not ok then
		warn(PREFIX, `could not move {child.Name} out of what the project owns`)
	end
end

-- Makes what `node` needs that takes a yield, where `instance` (nil when it is not
-- there yet) does not have it already
local function stage(instance, node)
	local make
	if node.model then
		if not instance or modelHashes[instance] ~= node.hash then
			make = fromModel
		end
	elseif isLong(node) and not (instance and instance.Source == node.properties.Source) then
		make = longScript
	end
	if make then
		-- One that fails is tried again in its turn, and said there
		local ok, made = pcall(make, node)
		if ok then
			staged[node] = made
		end
	end
	for _, child in node.children or {} do
		stage(instance and findChild(instance, child.name, child.className), child)
	end
end

-- A script too long to assign gives its place to one that has the new Source
local function replaceLong(instance, node)
	local made = take(node, longScript)
	for name, value in instance:GetAttributes() do
		made:SetAttribute(name, value)
	end
	for _, tag in CollectionService:GetTags(instance) do
		CollectionService:AddTag(made, tag)
	end
	for _, child in instance:GetChildren() do
		child.Parent = made
	end
	made.Parent = instance.Parent
	instance:Destroy()
	return made
end

function reconcile(instance, node)
	if isLong(node) and instance.Source ~= node.properties.Source then
		local ok, made = pcall(replaceLong, instance, node)
		if ok then
			instance = made
		end
	end
	applyOwn(instance, node)

	local existing = instance:GetChildren()
	local taken = {}
	for _, child in node.children or {} do
		local found
		if instance == game then
			found = findChild(game, child.name, child.className)
			if found then
				taken[found] = true
			end
		else
			for _, candidate in existing do
				if not taken[candidate] and candidate.Name == child.name and candidate.ClassName == child.className then
					found = candidate
					taken[candidate] = true
					break
				end
			end
		end

		if found and child.model and modelHashes[found] ~= child.hash then
			-- Nothing says what is in a model but the file: it is replaced whole
			found:Destroy()
			taken[found] = nil
			found = nil
		end
		if found then
			if not child.model then
				reconcile(found, child)
			end
		else
			-- The project names this: what has its name but not its class goes
			for _, candidate in existing do
				if not taken[candidate] and candidate.Parent == instance and candidate.Name == child.name then
					taken[candidate] = true
					discard(candidate)
				end
			end
			local ok, made = pcall(create, child)
			if ok then
				made.Parent = instance
			else
				warnOnce(`create {child.className}`, `{child.name}: {made}`)
			end
		end
	end

	if not node.ignoreUnknown and instance ~= game then
		for _, child in existing do
			if not taken[child] and not KEEP[child.ClassName] then
				discard(child)
			end
		end
	end
end

-- The instance a patch is about; nil if Studio's tree has moved away from it
local function resolvePath(path)
	local instance = game
	for _, step in path do
		instance = findChild(instance, step[1], step[2])
		if not instance then
			return nil
		end
	end
	return instance
end

-- All of them or none, and in one go: a play test copies the place as it is when it
-- starts, and the files of a build only work with each other (`bridge`'s tokens are
-- new in each production build). So nothing from TryBeginRecording on may yield.
-- False when a patch has nothing to apply to: the whole tree has to be sent
local function applyPatches(patches, keep, current)
	table.clear(staged)
	for _, patch in patches do
		local instance = resolvePath(patch.path)
		if not instance then
			return false
		end
		stage(instance, patch.node)
	end
	if not current() then
		return true
	end
	keepWhatGoes = keep
	local recording = ChangeHistoryService:TryBeginRecording("tilua-sync")
	local whole = true
	for _, patch in patches do
		-- Again: staging may have yielded, and an earlier patch may have replaced it
		local instance = resolvePath(patch.path)
		if instance then
			-- Only the whole tree says what is owned, and it can change only by being sent
			-- whole. Before, to know where things may go; after, for what it just made
			if #patch.path == 0 then
				collectOwned(patch.node)
			end
			reconcile(instance, patch.node)
			if #patch.path == 0 then
				collectOwned(patch.node)
			end
		else
			whole = false
		end
	end
	if recording then
		ChangeHistoryService:FinishRecording(recording, Enum.FinishRecordingOperation.Commit)
	end
	table.clear(staged)
	return whole
end

-- One at a time: what the project changes here is not a change to undo
-- `current` says whether they are still to be applied, once it is their turn
local function applyAlone(patches, keep, current)
	while applying do
		task.wait()
	end
	if not current() then
		return true
	end
	applying = true
	local ok, result = pcall(applyPatches, patches, keep, current)
	-- Deferred signals tell of these changes only once this yields: they are not Studio's
	task.wait()
	applying = false
	if not ok then
		error(result, 0)
	end
	return result
end

--------------------------------------------------------------------------------
-- Studio's tree, back to the project
--------------------------------------------------------------------------------

local function encode(instance)
	local node = { name = instance.Name, className = instance.ClassName }
	local children = instance:GetChildren()
	if #children > 0 then
		node.children = table.create(#children)
		for _, child in children do
			if not (child.Name == HELD and child.ClassName == "Folder") then
				table.insert(node.children, encode(child))
			end
		end
	end
	return node
end

local function studioTree()
	local root = { name = game.Name, className = "DataModel", children = {} }
	for _, name in SERVICES do
		local service = game:FindService(name)
		if service then
			table.insert(root.children, encode(service))
		end
	end
	return root
end

--------------------------------------------------------------------------------
-- Connection
--------------------------------------------------------------------------------

-- Tells this window from another with the same place id: an unpublished place's is 0
local WINDOW = HttpService:GenerateGUID(false)
local HERE = `place={place}&window={WINDOW}`

local held = false -- The user disconnected: nothing connects by itself until a click
local everConnected = false -- A connection was made this session: losing it is worth saying why
-- What each port serves, by port: { port, info } or { port, mismatch = its version }
local projects = {}
local unreachable -- Why nothing answered, when it is not only that nothing is serving
local confirming -- The session of the project whose Connect was clicked once, and has to be again
local connecting = false -- A click is being answered
local lastSync -- What the last sync did, for the window
local treeDirty = true

-- Asks every port at once what it serves
local function lookAround()
	local answered, waiting, blocked = {}, PORT_COUNT, nil
	for port = FIRST_PORT, FIRST_PORT + PORT_COUNT - 1 do
		task.spawn(function()
			local ok, info = pcall(request, port, "GET", `/api/info?{HERE}`)
			if not ok then
				local why = tostring(info)
				if not string.find(why, "ConnectFail", 1, true) then
					blocked = blocked or `port {port}: {why}`
				end
			elseif type(info) == "table" and info.protocol ~= nil then
				if tostring(info.protocol) ~= PROTOCOL then
					answered[port] = { port = port, name = tostring(info.name), mismatch = `one with protocol {info.protocol}` }
				elseif info.version ~= VERSION then
					-- A server from before it said its version sends none
					local theirs = if info.version == nil then "an older version" else tostring(info.version)
					answered[port] = { port = port, name = tostring(info.name), mismatch = theirs }
				else
					answered[port] = { port = port, name = info.name, info = info }
				end
			end
			waiting -= 1
		end)
	end
	-- One that does not answer does not keep the others from being shown
	local deadline = os.clock() + 5
	while waiting > 0 and os.clock() < deadline do
		task.wait()
	end
	return table.clone(answered), blocked
end

-- Does the project shut this place out, whatever the user clicks?
local function shutOut(info)
	local ids = info.placeIds or {}
	if #ids == 0 then
		return false
	end
	for _, id in ids do
		if tostring(id) == place then
			return false
		end
	end
	return true
end

-- The place this project syncs into when it is not this one: a click takes it over
local function otherPlace(info)
	if #(info.placeIds or {}) > 0 then
		return nil
	end
	if info.saved and tostring(info.saved.place) ~= place then
		return if info.saved.name ~= "" then `"{info.saved.name}" ({info.saved.place})` else `place {info.saved.place}`
	end
	for _, id in info.places or {} do
		if tostring(id) ~= place then
			return if tostring(id) == "0" then "an unpublished place" else `place {id}`
		end
	end
	return nil
end

--------------------------------------------------------------------------------
-- Window
--------------------------------------------------------------------------------

local CONNECTED = Color3.fromRGB(60, 180, 90)
local FAILED = Color3.fromRGB(220, 70, 70)

local widget = plugin:CreateDockWidgetPluginGui(
	"TiluaSync",
	DockWidgetPluginGuiInfo.new(Enum.InitialDockState.Float, true, false, 340, 380, 260, 200)
)
widget.Title = "tilua-sync"
widget.Name = "TiluaSync"

local background = Instance.new("ScrollingFrame")
background.Size = UDim2.new(1, 0, 1, 0)
background.CanvasSize = UDim2.new(0, 0, 0, 0)
background.AutomaticCanvasSize = Enum.AutomaticSize.Y
background.ScrollingDirection = Enum.ScrollingDirection.Y
background.ScrollBarThickness = 6
background.BorderSizePixel = 0
background.Parent = widget

local function stack(parent, inset, gap)
	local padding = Instance.new("UIPadding")
	padding.PaddingTop = UDim.new(0, inset)
	padding.PaddingBottom = UDim.new(0, inset)
	padding.PaddingLeft = UDim.new(0, inset)
	padding.PaddingRight = UDim.new(0, inset)
	padding.Parent = parent
	local layout = Instance.new("UIListLayout")
	layout.Padding = UDim.new(0, gap)
	layout.SortOrder = Enum.SortOrder.LayoutOrder
	layout.Parent = parent
end
stack(background, 12, 8)

local function label(parent, order, size)
	local text = Instance.new("TextLabel")
	text.BackgroundTransparency = 1
	text.Size = UDim2.new(1, 0, 0, 0)
	text.AutomaticSize = Enum.AutomaticSize.Y
	text.Font = Enum.Font.SourceSans
	text.TextSize = size
	text.TextWrapped = true
	text.TextXAlignment = Enum.TextXAlignment.Left
	text.LayoutOrder = order
	text.Parent = parent
	return text
end

local function textButton(parent, order, height)
	local made = Instance.new("TextButton")
	made.Size = UDim2.new(1, 0, 0, height)
	made.Font = Enum.Font.SourceSansSemibold
	made.TextSize = 15
	made.LayoutOrder = order
	made.Parent = parent
	return made
end

local statusLabel = label(background, 1, 20)
statusLabel.Font = Enum.Font.SourceSansSemibold
local detailLabel = label(background, 2, 15)
local syncLabel = label(background, 3, 15)
local heldButton = textButton(background, 100, 26)

-- One for each port, shown while something is served there
local cards = {}
for port = FIRST_PORT, FIRST_PORT + PORT_COUNT - 1 do
	local frame = Instance.new("Frame")
	frame.Size = UDim2.new(1, 0, 0, 0)
	frame.AutomaticSize = Enum.AutomaticSize.Y
	frame.LayoutOrder = 10 + port - FIRST_PORT
	frame.Visible = false
	frame.Parent = background
	stack(frame, 8, 4)
	local title = label(frame, 1, 17)
	title.Font = Enum.Font.SourceSansSemibold
	cards[port] = { frame = frame, title = title, about = label(frame, 2, 14), warning = label(frame, 3, 14), button = textButton(frame, 4, 28) }
end

local function themeColor(item)
	return settings().Studio.Theme:GetColor(item)
end

-- What a card says of its project, and what its button does: nothing without a name for it
local function describe(project)
	if project.mismatch then
		return `Port {project.port}`, `Version mismatch: it is {project.mismatch}, this plugin is {VERSION}.`, nil
	end
	local info = project.info
	local about = { `Port {project.port}` }
	if info.folder and info.folder ~= "" then
		table.insert(about, 1, info.folder)
	end
	local build = info.build or {}
	if build.type then
		table.insert(about, build.type)
	end
	local lines = { table.concat(about, "  |  ") }
	local other = otherPlace(info)
	if #(info.placeIds or {}) > 0 then
		table.insert(lines, `Places: {table.concat(info.placeIds, ", ")} (servePlaceIds)`)
	elseif info.saved and not other then
		table.insert(lines, "Syncs into this place")
	elseif not other then
		table.insert(lines, "Not synced into a place yet")
	else
		table.insert(lines, `Syncs into {other}`)
	end
	local warnings = {}
	if build.ok == false then
		table.insert(warnings, "Its last build failed: see `tilua-sync status`.")
	end
	if active and active.port == project.port then
		return table.concat(lines, "\n"), table.concat(warnings, "\n"), "Disconnect"
	end
	if shutOut(info) then
		table.insert(warnings, `It does not list this place ({place}) in servePlaceIds.`)
		return table.concat(lines, "\n"), table.concat(warnings, "\n"), nil
	end
	local action = if active then "Switch to this" else "Connect"
	if other and confirming == info.session then
		table.insert(warnings, `This project syncs into {other}, not this place. Connecting overwrites "{game.Name}" ({place}), and it becomes this project's place.`)
		action = "Overwrite this place"
	end
	return table.concat(lines, "\n"), table.concat(warnings, "\n"), action
end

-- The window, from the state above
local function refresh()
	local count, usable, mismatch, listed = 0, 0, nil, 0
	for port, card in cards do
		local project = projects[port]
		card.frame.Visible = project ~= nil
		if project then
			count += 1
			if project.mismatch then
				mismatch = project.mismatch
			elseif not shutOut(project.info) then
				usable += 1
				if project.info.approved then
					listed += 1
				end
			end
			local about, warning, action = describe(project)
			local on = active ~= nil and active.port == port
			card.title.Text = project.name
			card.title.TextColor3 = if on then CONNECTED else themeColor(Enum.StudioStyleGuideColor.MainText)
			card.about.Text = about
			card.warning.Text = warning
			card.warning.Visible = warning ~= ""
			card.button.Text = action or "Not available"
			card.button.Active = action ~= nil
			card.button.AutoButtonColor = action ~= nil
			card.button.TextTransparency = if action then 0 else 0.5
		end
	end

	local status, detail
	if active then
		status, detail = "Connected", `{active.name}, port {active.port}`
	elseif usable > 0 then
		status = if usable == 1 then "Project found" else "Choose a project"
		detail = "Connecting overwrites what the project maps in this place."
		if listed > 1 and not held then
			detail = `{listed} projects sync into this place, so none connects by itself. {detail}`
		end
	elseif mismatch then
		status = "Version mismatch"
		detail = `This plugin is {VERSION}, tilua-sync is {mismatch}. Restart Studio; if this stays, restart \`tilua-sync connect\`.`
	elseif count > 0 then
		status, detail = "Not available", `No project here lists this place ({place}) in servePlaceIds.`
	else
		status, detail = "No project", "Run `tilua-sync connect` in the project's folder."
		if unreachable then
			detail ..= `\nStudio could not ask: {unreachable}`
		end
	end

	statusLabel.Text = status
	statusLabel.TextColor3 = if active then CONNECTED elseif status == "Version mismatch" then FAILED else themeColor(Enum.StudioStyleGuideColor.MainText)
	detailLabel.Text = detail
	syncLabel.Text = if active and lastSync then lastSync else ""
	syncLabel.Visible = active ~= nil and lastSync ~= nil

	local folder = heldFolder(false)
	local items = if folder then #folder:GetChildren() else 0
	heldButton.Text = `Show {items} held item{if items == 1 then "" else "s"}`
	heldButton.Visible = items > 0
end

local function applyTheme()
	background.BackgroundColor3 = themeColor(Enum.StudioStyleGuideColor.MainBackground)
	detailLabel.TextColor3 = themeColor(Enum.StudioStyleGuideColor.MainText)
	syncLabel.TextColor3 = themeColor(Enum.StudioStyleGuideColor.DimmedText)
	local buttons = { heldButton }
	for _, card in cards do
		card.frame.BackgroundColor3 = themeColor(Enum.StudioStyleGuideColor.InputFieldBackground)
		card.frame.BorderColor3 = themeColor(Enum.StudioStyleGuideColor.Border)
		card.about.TextColor3 = themeColor(Enum.StudioStyleGuideColor.DimmedText)
		card.warning.TextColor3 = FAILED
		table.insert(buttons, card.button)
	end
	for _, each in buttons do
		each.BackgroundColor3 = themeColor(Enum.StudioStyleGuideColor.MainButton)
		each.TextColor3 = themeColor(Enum.StudioStyleGuideColor.ButtonText)
		each.BorderColor3 = themeColor(Enum.StudioStyleGuideColor.Border)
	end
	refresh()
end

settings().Studio.ThemeChanged:Connect(applyTheme)
applyTheme()

button:SetActive(widget.Enabled)
button.Click:Connect(function()
	widget.Enabled = not widget.Enabled
end)
widget:GetPropertyChangedSignal("Enabled"):Connect(function()
	button:SetActive(widget.Enabled)
end)

heldButton.MouseButton1Click:Connect(function()
	local folder = heldFolder(false)
	if folder then
		game:GetService("Selection"):Set({ folder })
	end
end)

--------------------------------------------------------------------------------
-- Running
--------------------------------------------------------------------------------

-- Runs until the connection ends, or is no longer the one that is active
local function sync(connection)
	local port, name = connection.port, connection.name
	local function current()
		return active == connection
	end
	lastSync = nil
	refresh()
	everConnected = true
	print(PREFIX, `connected place {place} to {name} on port {port}`)
	local cursor = 0
	treeDirty = true
	rememberParents()
	noJobs = false
	local query = `{HERE}&context=edit`
	local jobs = task.spawn(takeJobs, port, query, current)
	-- What the edit session says, while it syncs; and the loop that takes scripts,
	-- started again if something stopped it
	task.spawn(function()
		while current() do
			sendLogs(port)
			if not noJobs and coroutine.status(jobs) == "dead" then
				warn(PREFIX, "the loop taking `tilua-sync run` scripts stopped: started again")
				jobs = task.spawn(takeJobs, port, query, current)
			end
			task.wait(0.5)
		end
	end)
	local named = HttpService:UrlEncode(game.Name)
	while current() do
		local ok, changes = pcall(request, port, "GET", `/api/changes?cursor={cursor}&{HERE}&name={named}`)
		if not current() then
			return
		end
		if not ok then
			warn(PREFIX, `disconnected from {name} on port {port}: {changes}`)
			break
		end
		if #changes.patches > 0 then
			local applied, whole = pcall(applyAlone, changes.patches, cursor == 0, current)
			if not current() then
				return
			end
			if not applied then
				warn(PREFIX, `sync failed: {whole}`)
				lastSync = "Last sync failed: see Output"
				whole = false
			end
			-- A patch that found nothing to apply to: start again from the whole tree
			cursor = if whole then changes.cursor else 0
			if whole then
				print(PREFIX, `synced {#changes.patches} change(s)`)
				lastSync = `Synced at {os.date("%X")}`
			end
			refresh()
		else
			cursor = changes.cursor
		end
	end
	if current() then
		active = nil
	end
	refresh()
end

local function start(project)
	active = { port = project.port, name = project.name }
	task.spawn(sync, active)
end

-- Ends the connection; its project no longer connects to this place by itself
local function leave(why)
	local connection = active
	active = nil
	print(PREFIX, `disconnected from {connection.name} on port {connection.port}: {why}`)
	pcall(request, connection.port, "POST", `/api/disconnect?{HERE}`)
end

local function clicked(project)
	if connecting or project == nil then
		return
	end
	if active and active.port == project.port then
		held = true
		leave("Disconnect was clicked")
		return
	end
	local info = project.info
	if info == nil or shutOut(info) then
		return
	end
	if otherPlace(info) and confirming ~= info.session then
		confirming = info.session
		return
	end
	confirming = nil
	connecting = true
	-- For the project the window showed: another may be on its port by now
	local named = HttpService:UrlEncode(game.Name)
	local ok, why = pcall(request, project.port, "POST", `/api/connect?{HERE}&session={info.session}&name={named}`)
	connecting = false
	if not ok then
		warn(PREFIX, `could not connect to {project.name} on port {project.port}: {why}`)
		return
	end
	if active then
		leave(`{project.name} was chosen instead`)
	end
	held = false
	start(project)
end

for port, card in cards do
	card.button.MouseButton1Click:Connect(function()
		clicked(projects[port])
		refresh()
	end)
end

-- A change Studio made to what the project owns does not stay; anywhere else, it says
-- where the instance belongs
local function watchOwned(instance)
	if isOwned(instance) then
		if active and not applying then
			ownedDirty = true
		end
	elseif instance:IsDescendantOf(game) then
		lastParent[instance] = instance.Parent
	end
end

game.DescendantAdded:Connect(function(instance)
	treeDirty = true
	watchOwned(instance)
end)
game.DescendantRemoving:Connect(function(instance)
	treeDirty = true
	if active and not applying and isOwned(instance) then
		ownedDirty = true
	end
end)
game.ItemChanged:Connect(function(instance, property)
	if property == "Name" or property == "Parent" then
		treeDirty = true
		watchOwned(instance)
	elseif active and not applying and isOwned(instance) then
		ownedDirty = true
	end
end)

task.spawn(function()
	while true do
		task.wait(0.5)
		if active and ownedDirty and not applying then
			ownedDirty = false
			local connection = active
			local ok, changes = pcall(request, connection.port, "GET", `/api/changes?cursor=0&resync=1&{HERE}`)
			if ok and active == connection then
				local applied, problem = pcall(applyAlone, changes.patches, true, function()
					return active == connection
				end)
				refresh()
				if not applied then
					warn(PREFIX, `could not put the project back: {problem}`)
				end
			elseif not ok then
				ownedDirty = true
			end
		end
	end
end)

task.spawn(function()
	while true do
		task.wait(1)
		if active and treeDirty then
			treeDirty = false
			local ok = pcall(function()
				request(active.port, "POST", `/api/tree?{HERE}`, HttpService:JSONEncode(studioTree()))
			end)
			if not ok then
				treeDirty = true
				task.wait(2)
			end
		end
	end
end)

-- Why this place is not connecting, as last said in Output: each reason once, until it changes
local lastProblem
local function tell(problem)
	if problem ~= lastProblem and problem ~= nil then
		warn(PREFIX, problem)
	end
	lastProblem = problem
end

task.spawn(function()
	while true do
		projects, unreachable = lookAround()
		-- The projects that sync into this place: one connects by itself, of several the user picks
		local own, mismatch, shut = {}, nil, nil
		for _, project in projects do
			if project.mismatch then
				mismatch = project.mismatch
			elseif shutOut(project.info) then
				shut = project
			elseif project.info.approved then
				table.insert(own, project)
			end
		end
		if active then
			tell(nil)
		elseif #own == 1 and not held and not connecting then
			tell(nil)
			start(own[1])
		elseif next(projects) == nil then
			-- Only once there was a connection: every other place the plugin loads in
			-- looks too, and nothing serving is no problem there
			if everConnected and not held then
				tell(`cannot reach \`tilua-sync connect\`{if unreachable then `: {unreachable}` else " (is it running?)"}`)
			end
		elseif #own > 1 and not held then
			tell("several projects sync into this place: choose one in the tilua-sync window")
		elseif mismatch then
			tell(`version mismatch: this plugin is {VERSION} and tilua-sync is {mismatch}. Restart Studio; if this stays, restart \`tilua-sync connect\``)
		elseif shut then
			tell(`{shut.name} on port {shut.port} does not list this place ({place}) in servePlaceIds`)
		else
			tell(nil)
		end
		refresh()
		task.wait(if active then 5 else 2)
	end
end)
