-- Studio, as much of it as the plugin touches. test/run.ts appends `RESPONSES`,
-- the plugin, and what it checks.
local Instance_ = {}
local signal = { Connect = function() end }
local classes = {}
local function newInstance(className, name)
	local self = { __children = {}, __props = { Name = name or className, ClassName = className }, __attrs = {} }
	if className == "TextButton" then
		self.__props.MouseButton1Click = makeSignal()
	end
	if className == "RemoteEvent" then
		self.__props.OnServerEvent = makeSignal()
		self.__props.OnClientEvent = makeSignal()
	end
	return setmetatable(self, Instance_)
end
Instance_.__index = function(self, key)
	local method = rawget(Instance_, key)
	if method then
		return method
	end
	local value = self.__props[key]
	if value ~= nil then
		return value
	end
	if key == "Parent" then
		return nil
	end
	if self.__props.ClassName == "DockWidgetPluginGui" and key == "Enabled" then
		return true
	end
	local defaults = classes[self.__props.ClassName]
	if defaults and defaults[key] ~= nil then
		return defaults[key]
	end
	-- A child, by its name
	for _, c in self.__children do
		if c.__props.Name == key then
			return c
		end
	end
	error(`{key} is not a valid member of {self.__props.ClassName}`)
end
Instance_.__newindex = function(self, key, value)
	if key == "Source" and #value >= 200000 then
		error("Unable to assign property Source. Provided string length is greater than or equal to max length (200000)")
	end
	if key == "Parent" then
		local old = self.__props.Parent
		if old then
			table.remove(old.__children, table.find(old.__children, self))
		end
		if value then
			table.insert(value.__children, self)
		end
		self.__props.Parent = value
		if startScript then
			startScript(self)
		end
		return
	end
	self.__props[key] = value
end
function Instance_:GetChildren()
	return table.clone(self.__children)
end
function Instance_:Destroy()
	self.Parent = nil
end
function Instance_:GetAttribute(name)
	return self.__attrs[name]
end
function Instance_:SetAttribute(name, value)
	self.__attrs[name] = value
end
function Instance_:GetAttributes()
	return table.clone(self.__attrs)
end
function Instance_:SetEntries(entries)
	self.__props.Entries = entries
end
function Instance_:GetPropertyChangedSignal()
	return signal
end
function Instance_:GetDescendants()
	local all = {}
	local function walk(at)
		for _, c in at.__children do
			table.insert(all, c)
			walk(c)
		end
	end
	walk(self)
	return all
end
function Instance_:GetFullName()
	local names = { self.Name }
	local at = self.__props.Parent
	while at and at.__props.ClassName ~= "DataModel" do
		table.insert(names, 1, at.Name)
		at = at.__props.Parent
	end
	return table.concat(names, ".")
end
function Instance_:FindFirstChild(name)
	for _, c in self.__children do
		if c.Name == name then
			return c
		end
	end
	return nil
end
-- Waits for it, as Studio does when it is still to replicate
function Instance_:WaitForChild(name)
	while true do
		local found = self:FindFirstChild(name)
		if found then
			return found
		end
		coroutine.yield("waiting")
	end
end
-- What a RemoteEvent was fired with: `firedServer` a client's, `firedClient` the server's
firedServer = {}
firedClient = {}
function Instance_:FireServer(...)
	table.insert(firedServer, table.pack(...))
end
function Instance_:FireClient(player, ...)
	table.insert(firedClient, { player = player, args = table.pack(...) })
end
function Instance_:IsA(className)
	return self.__props.ClassName == className
end
local function find(self, name)
	for _, c in self.__children do
		if c.ClassName == name then
			return c
		end
	end
	return nil
end
Instance_.FindService = find
local handlers = {}
local function recording(name)
	return {
		Connect = function(_, handler)
			handlers[name] = handler
		end,
	}
end
Instance_.DescendantAdded = recording("added")
Instance_.DescendantRemoving = recording("removing")
Instance_.ItemChanged = recording("changed")
function fireEvent(name, ...)
	handlers[name](...)
end
local rootHandlers = {}
Instance_.DescendantAdded = {
	Connect = function(_, handler)
		handlers.added = handlers.added or handler
		table.insert(rootHandlers, handler)
		return { Disconnect = function() end }
	end,
}
-- What a move inside the place does: `game` itself is not told
function fireMoved(instance)
	for _, handler in rootHandlers do
		handler(instance)
	end
end
function Instance_:IsDescendantOf(ancestor)
	local at = self.__props.Parent
	while at do
		if at == ancestor then
			return true
		end
		at = at.__props.Parent
	end
	return false
end
function makeInstance(className, name, parent)
	local instance = newInstance(className, name)
	instance.Parent = parent
	return instance
end

game = newInstance("DataModel", "Place")
game.__props.PlaceId = 123
for _, name in { "ReplicatedStorage", "ServerScriptService", "StarterPlayer", "Workspace", "Lighting", "ServerStorage" } do
	newInstance(name).Parent = game
end
newInstance("StarterPlayerScripts").Parent = find(game, "StarterPlayer")
local rs = find(game, "ReplicatedStorage")
local shared = newInstance("Folder", "Shared")
shared.Parent = rs
newInstance("ModuleScript", "Stale").Parent = shared
newInstance("Folder", "Assets").Parent = rs -- Not mapped: stays
newInstance("Part", "Mine").Parent = find(game, "Workspace") -- Not mapped: stays
newInstance("Terrain", "Terrain").Parent = find(game, "Workspace")

posted = {}
requested = {} -- Each URL of a POST
-- What each port serves; `approved` is what the server says of this place
PROJECTS = nil
jobPolls = {} -- Each URL the plugin asked for scripts with
created = {} -- The last instance made of each class
ui = {}
function projectAt(url)
	if PROJECTS == nil then
		PROJECTS = {
			[34880] = { name = "fixture", session = "s1", folder = "code/fixture", placeIds = PLACE_IDS, places = { "123" }, approved = table.find(PLACE_IDS or {}, 123) ~= nil },
		}
	end
	return PROJECTS[tonumber(string.match(url, "localhost:(%d+)"))]
end
changesAsked = {} -- The port of each poll for changes
local function http(options)
	-- As Studio when it refuses a request before sending it (BLOCKED is its message)
	if BLOCKED then
		error(BLOCKED, 0)
	end
	if options.Method == "POST" then
		table.insert(posted, options.Body)
		table.insert(requested, options.Url)
		local project = projectAt(options.Url)
		if project and string.find(options.Url, "/api/connect?", 1, true) then
			if string.match(options.Url, "session=([^&]*)") ~= project.session then
				return { Success = false, StatusCode = 409, Body = { error = "not the project shown" } }
			end
			project.approved = true
			project.saved = { place = "123", name = "Place" }
		elseif project and string.find(options.Url, "/api/disconnect?", 1, true) then
			project.approved = false
			project.saved = nil
		end
		return { Success = true, StatusCode = 200, Body = {} }
	end
	if string.find(options.Url, "/api/info", 1, true) then
		local project = projectAt(options.Url)
		if not project then
			error("HttpError: ConnectFail", 0)
		end
		local info = table.clone(project)
		info.protocol = 1
		info.version = project.version or SERVER_VERSION
		return { Success = true, StatusCode = 200, Body = info }
	end
	if string.find(options.Url, "/api/jobs", 1, true) then
		table.insert(jobPolls, options.Url)
		-- What `tilua-sync run` sent, once; then nothing more
		-- A play test's server asks for its clients' too: `CLIENT_JOBS`, once
		if string.find(options.Url, "context=client", 1, true) then
			if CLIENT_JOBS and not clientJobsTaken then
				clientJobsTaken = true
				return { Success = true, StatusCode = 200, Body = { jobs = CLIENT_JOBS } }
			end
		elseif JOBS and not jobsTaken then
			jobsTaken = true
			return { Success = true, StatusCode = 200, Body = { jobs = JOBS } }
		end
		while true do
			coroutine.yield("waiting")
		end
	end
	if string.find(options.Url, "/api/changes", 1, true) then
		table.insert(changesAsked, tonumber(string.match(options.Url, "localhost:(%d+)")))
		local cursor = tonumber(string.match(options.Url, "cursor=(%d+)"))
		local response = RESPONSES[cursor]
		while not response do
			coroutine.yield("finished")
			response = RESPONSES[cursor]
		end
		return { Success = true, StatusCode = 200, Body = response }
	end
	return { Success = false, StatusCode = 0, Body = "" }
end
logHandlers = {}
-- Globals as a script sees them: its own `script`, the rest shared
local globals = getfenv()
function scriptEnv(instance)
	return setmetatable({ script = instance }, { __index = globals, __newindex = globals })
end
-- A ModuleScript loads its Source; one that does not parse says so in the output, as Studio does
-- The modules required as they are, by name: what a run copies is not among them
realRequired = {}
requiredPaths = {} -- Where each was, when required
-- Each module returns what it did the first time, as Roblox's cache of modules does
local requireCache = {}
require = function(module)
	local cached = requireCache[module]
	if cached then
		return cached[1]
	end
	table.insert(realRequired, module.Name)
	table.insert(requiredPaths, module:GetFullName())
	local chunk, problem = loadstring(module.Source, "=" .. module:GetFullName())
	if not chunk then
		for _, handler in table.clone(logHandlers) do
			handler(problem, Enum.MessageType.MessageError)
		end
		error("Requested module experienced an error while loading", 2)
	end
	setfenv(chunk, scriptEnv(module))
	local value = chunk()
	requireCache[module] = { value }
	return value
end
local services = {
	HttpService = {
		RequestAsync = function(_, options)
			-- As Roblox: a play test's client may not, not even a plugin there
			if PLAY_CONTEXT == "client" then
				error("Http requests can only be executed by game server")
			end
			return http(options)
		end,
		JSONDecode = function(_, body)
			return body
		end,
		JSONEncode = function(_, value)
			return value
		end,
		UrlEncode = function(_, text)
			return text
		end,
		GenerateGUID = function()
			return "window-1"
		end,
	},
	Selection = {
		Set = function(_, list)
			selected = list
		end,
	},
	-- A play test's DataModel when the test sets PLAY_CONTEXT ("server" or "client")
	RunService = {
		IsEdit = function()
			return PLAY_CONTEXT == nil
		end,
		IsServer = function()
			return PLAY_CONTEXT ~= "client"
		end,
		-- Studio's Stop button, in `runStopped`
		Stop = function()
			runStopped = true
		end,
	},
	Players = { LocalPlayer = { Name = "Player1" } },
	-- What it was asked to do, in `studioTest`
	StudioTestService = {
		ExecutePlayModeAsync = function()
			studioTest = "play"
		end,
		ExecuteRunModeAsync = function()
			studioTest = "run"
		end,
		EndTest = function()
			studioTest = "ended"
		end,
	},
	CollectionService = {
		AddTag = function() end,
		GetTags = function()
			return {}
		end,
	},
	-- As Studio (measured): it yields for a script in the game, and not for one outside it
	ScriptEditorService = {
		FindScriptDocument = function(_, instance)
			return openDocuments and openDocuments[instance]
		end,
		UpdateSourceAsync = function(_, instance, change)
			if instance.Parent then
				coroutine.yield("waiting")
			end
			instance.__props.Source = change()
		end,
	},
	LogService = {
		MessageOut = {
			Connect = function(_, handler)
				table.insert(logHandlers, handler)
				return {
					Disconnect = function()
						table.remove(logHandlers, table.find(logHandlers, handler))
					end,
				}
			end,
		},
	},
	ChangeHistoryService = {
		TryBeginRecording = function()
			return "id"
		end,
		FinishRecording = function() end,
	},
}
function Instance_:GetService(name)
	if services[name] then
		return services[name]
	end
	local found = find(self, name)
	if found then
		return found
	end
	error(`no service {name}`)
end
Instance = {
	new = function(className)
		local instance = newInstance(className)
		created[className] = instance
		table.insert(ui, instance)
		return instance
	end,
}

local function valueType(kind)
	local metatable = {
		__eq = function(a, b)
			for i, v in a.args do
				if v ~= b.args[i] then
					return false
				end
			end
			return true
		end,
	}
	return {
		new = function(...)
			local args = { ... }
			local value = { kind = kind, args = args }
			if kind == "Vector3" then
				value.X, value.Y, value.Z = args[1], args[2], args[3]
			end
			return setmetatable(value, metatable)
		end,
	}
end
for _, kind in {
	"Vector3", "Vector2", "Color3", "CFrame", "Vector3int16", "Vector2int16", "UDim", "UDim2", "NumberRange", "Rect",
	"NumberSequence", "ColorSequence", "NumberSequenceKeypoint", "ColorSequenceKeypoint", "BrickColor", "Font",
	"PhysicalProperties",
} do
	getfenv()[kind] = valueType(kind)
end
local realTypeof = typeof
typeof = function(value)
	if type(value) == "table" and getmetatable(value) == Instance_ then
		return "Instance"
	end
	if type(value) == "table" and rawget(value, "__enum") then
		return "EnumItem"
	end
	if type(value) == "table" and rawget(value, "kind") then
		return value.kind
	end
	return realTypeof(value)
end
local Material = {
	FromName = function(_, name)
		return { __enum = true, Name = name }
	end,
	FromValue = function(_, value)
		return { __enum = true, Value = value }
	end,
}
Color3.fromRGB = Color3.new
-- Any other enum item is its own name
Enum = setmetatable({ FinishRecordingOperation = { Commit = 1 } }, {
	__index = function(_, enum)
		return setmetatable({}, {
			__index = function(_, item)
				return `{enum}.{item}`
			end,
		})
	end,
})
DockWidgetPluginGuiInfo = { new = function() end }
settings = function()
	return {
		Studio = {
			ThemeChanged = signal,
			Theme = {
				GetColor = function()
					return Color3.new(0, 0, 0)
				end,
			},
		},
	}
end
-- The button of the card for `port`: the first of the window's is the held items'
function cardButton(port)
	local n = 0
	for _, made in ui do
		if made.ClassName == "TextButton" then
			n += 1
			if n == port - 34880 + 2 then
				return made
			end
		end
	end
	error("no card for " .. port)
end
function clickAction(port)
	cardButton(port or 34880).MouseButton1Click:Fire()
end
classes.DockWidgetPluginGui = { Enabled = true }
classes.Part = {
	Anchored = false,
	Size = Vector3.new(1, 1, 1),
	Color = Color3.new(0, 0, 0),
	Position = Vector3.new(0, 0, 0),
	Material = { __enum = true, EnumType = Material, Name = "Plastic" },
}
classes.Configuration = { Archivable = true }
classes.StarterPlayer = { NameDisplayDistance = 100 }
classes.IntValue = { Value = 0 }
classes.ModuleScript = { Source = "" }
classes.LocalScript = { Source = "" }
classes.Script = { Source = "", RunContext = { __enum = true, EnumType = Material, Name = "Legacy" } }
classes.StringValue = { Value = "" }

local coroutines = {}
task = {
	spawn = function(body, ...)
		local args = table.pack(...)
		local thread = coroutine.create(function()
			return body(table.unpack(args, 1, args.n))
		end)
		table.insert(coroutines, thread)
		return thread
	end,
	wait = function()
		coroutine.yield("waiting")
	end,
	cancel = function(thread)
		coroutine.close(thread)
	end,
}
task.defer = task.spawn
-- A signal: what is connected is called when it fires
function makeSignal()
	local signal = { kind = "RBXScriptSignal", handlers = {} }
	function signal:Connect(handler)
		local connection = { Connected = true }
		function connection.Disconnect()
			connection.Connected = false
			table.remove(signal.handlers, table.find(signal.handlers, handler))
		end
		table.insert(signal.handlers, handler)
		return connection
	end
	function signal:Fire(...)
		for _, handler in table.clone(signal.handlers) do
			handler(...)
		end
	end
	return signal
end
services.Players.PlayerRemoving = makeSignal()
services.Players.LocalPlayer = newInstance("Player", "Player1")
newInstance("PlayerScripts").Parent = services.Players.LocalPlayer

-- In a play test a Script (a LocalScript in a client) runs once it is in the place,
-- as a thread of its own; `startedScripts` names each
startedScripts = {}
function startScript(instance)
	local class = instance.__props.ClassName
	if PLAY_CONTEXT == nil or instance.__props.__started or (class ~= "Script" and class ~= "LocalScript")
		or not (instance:IsDescendantOf(game) or instance:IsDescendantOf(services.Players.LocalPlayer))
	then
		return
	end
	instance.__props.__started = true
	table.insert(startedScripts, instance:GetFullName())
	local chunk = assert(loadstring(instance.Source, "=" .. instance:GetFullName()))
	setfenv(chunk, scriptEnv(instance))
	task.spawn(chunk)
end

-- Invoke waits for OnInvoke, as Roblox does
classes.BindableFunction = {}
function Instance_:Invoke(...)
	while rawget(self.__props, "OnInvoke") == nil do
		coroutine.yield("waiting")
	end
	return self.__props.OnInvoke(...)
end
function Instance_:Fire(...)
	self.Event:Fire(...)
end
local pluginSettings = {}
plugin = {
	CreateDockWidgetPluginGui = function()
		return newInstance("DockWidgetPluginGui")
	end,
	CreateToolbar = function()
		return {
			CreateButton = function()
				return { SetActive = function() end, Click = signal }
			end,
		}
	end,
	GetSetting = function(_, key)
		return pluginSettings[key]
	end,
	SetSetting = function(_, key, value)
		pluginSettings[key] = value
	end,
}
local realPrint = print
report = realPrint
warnings = {}
warn = function(...)
	table.insert(warnings, table.concat({ ... }, " "))
end
print = function() end

-- Resumes the plugin's threads until it asks for a revision past the last one
function runToEnd(rounds)
	for _ = 1, rounds or 200 do
		for _, thread in coroutines do
			if coroutine.status(thread) == "suspended" then
				local ok, state = coroutine.resume(thread)
				if not ok then
					error(debug.traceback(thread, state))
				end
				if state == "finished" and not rounds then
					return
				end
			end
		end
	end
	if not rounds then
		error("the plugin never asked for the last revision")
	end
end

function child(parent, ...)
	for _, name in { ... } do
		local found
		for _, c in parent.__children do
			if c.Name == name then
				found = c
			end
		end
		if not found then
			return nil
		end
		parent = found
	end
	return parent
end

local clock = 0
DateTime = {
	now = function()
		clock += 1
		return { UnixTimestampMillis = clock }
	end,
}
