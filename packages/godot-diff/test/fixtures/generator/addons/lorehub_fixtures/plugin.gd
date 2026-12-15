@tool
extends EditorPlugin

# Drives the editor through a fixed sequence of edits. After every save the
# saved file's bytes are copied to $LOREHUB_OUT/<step>-<file>. The plan comes
# from $LOREHUB_PLAN: "base" (build and edit from scratch), "resave" (open
# main.tscn, save, rename, save: for scenes made by an older editor), "tiles"
# (a TileMapLayer's cells, G1.5: each snap also records the cells the engine
# reads back from the saved file, as the expected data for the decoder),
# "project" (project settings saved by ProjectSettings.save(): main scene, input
# actions, autoloads, other settings; G1.5 PR 4a).

var out := ""

func _enter_tree() -> void:
	out = OS.get_environment("LOREHUB_OUT")
	_run.call_deferred()

func _wait() -> void:
	var fs := EditorInterface.get_resource_filesystem()
	for i in 10:
		await get_tree().process_frame
	while fs.is_scanning():
		await get_tree().process_frame
	for i in 5:
		await get_tree().process_frame

func _snap(step: String, path: String) -> void:
	var bytes := FileAccess.get_file_as_bytes(path)
	var f := FileAccess.open(out.path_join(step + "-" + path.get_file()), FileAccess.WRITE)
	f.store_buffer(bytes)
	f.close()
	print("LOREHUB snap ", step, " ", path, " ", bytes.size())

func _save_open(step: String, path: String) -> void:
	EditorInterface.mark_scene_as_unsaved()
	EditorInterface.save_scene()
	await _wait()
	_snap(step, path)

func _run() -> void:
	await _wait()
	var plan := OS.get_environment("LOREHUB_PLAN")
	print("LOREHUB plan ", plan, " ", Engine.get_version_info().string)
	if plan == "base":
		await _base()
	elif plan == "resave":
		await _resave()
	elif plan == "instances":
		await _instances()
	elif plan == "tiles":
		await _tiles()
	elif plan == "project":
		await _project()
	print("LOREHUB done")
	get_tree().quit()

func _build_enemy() -> void:
	var root := Area2D.new()
	root.name = "Enemy"
	var body := Sprite2D.new(); body.name = "Body"; root.add_child(body); body.owner = root
	var hit := CollisionShape2D.new(); hit.name = "Hitbox"; root.add_child(hit); hit.owner = root
	var circle := CircleShape2D.new(); circle.radius = 12.0
	hit.shape = circle
	var ps := PackedScene.new(); ps.pack(root)
	ResourceSaver.save(ps, "res://enemy.tscn")
	root.free()

func _build_stats() -> void:
	var s: Resource = load("res://stats.gd").new()
	s.health = 100
	s.speed = 3.5
	s.title = "Scout"
	s.tags = PackedStringArray(["fast", "small"])
	var c := Curve.new()
	c.add_point(Vector2(0, 0))
	c.add_point(Vector2(1, 0.75))
	s.curve = c
	s.extra = {"armor": 2, "name": "scout"}
	ResourceSaver.save(s, "res://stats.tres")

func _build_main() -> void:
	var root := Node2D.new()
	root.name = "Main"
	root.set_script(load("res://main.gd"))
	root.stats = load("res://stats.tres")
	var player := CharacterBody2D.new(); player.name = "Player"; root.add_child(player); player.owner = root
	player.position = Vector2(64, 32)
	player.add_to_group("players", true)
	player.add_to_group("savable", true)
	var sprite := Sprite2D.new(); sprite.name = "Sprite"; player.add_child(sprite); sprite.owner = root
	sprite.modulate = Color(1, 0.5, 0.25, 1)
	var shape := CollisionShape2D.new(); shape.name = "Shape"; player.add_child(shape); shape.owner = root
	var rect := RectangleShape2D.new(); rect.size = Vector2(16, 24)
	shape.shape = rect
	var timer := Timer.new(); timer.name = "Timer"; root.add_child(timer); timer.owner = root
	timer.wait_time = 2.0
	var score := Label.new(); score.name = "Score"; root.add_child(score); score.owner = root
	score.text = "0"
	var enemy: Node = load("res://enemy.tscn").instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
	enemy.name = "Enemy"; root.add_child(enemy); enemy.owner = root
	enemy.position = Vector2(200, 40)
	enemy.get_node("Body").modulate = Color(0.2, 1, 0.2, 1)
	root.set_editable_instance(enemy, true)
	timer.timeout.connect(Callable(root, "_on_timer_timeout").bind(1), CONNECT_PERSIST)
	enemy.body_entered.connect(Callable(root, "_on_enemy_hit"), CONNECT_PERSIST | CONNECT_DEFERRED)
	var ps := PackedScene.new(); ps.pack(root)
	ResourceSaver.save(ps, "res://main.tscn")
	root.free()

func _base() -> void:
	_build_enemy()
	_build_stats()
	EditorInterface.get_resource_filesystem().scan()
	await _wait()
	_build_main()
	EditorInterface.get_resource_filesystem().scan()
	await _wait()
	_snap("00-created", "res://enemy.tscn")
	_snap("00-created", "res://stats.tres")
	_snap("00-created", "res://main.tscn")
	# Editor save of the scene as created.
	EditorInterface.open_scene_from_path("res://main.tscn")
	await _wait()
	await _save_open("01-editor-save", "res://main.tscn")
	await _save_open("02-resave", "res://main.tscn")
	var root := EditorInterface.get_edited_scene_root()
	root.get_node("Score").name = "ScoreLabel"
	await _save_open("03-rename", "res://main.tscn")
	root = EditorInterface.get_edited_scene_root()
	var sprite := root.get_node("Player/Sprite")
	sprite.reparent(root)
	sprite.owner = root
	await _save_open("04-reparent", "res://main.tscn")
	root = EditorInterface.get_edited_scene_root()
	root.move_child(root.get_node("Timer"), 0)
	await _save_open("05-reorder", "res://main.tscn")
	root = EditorInterface.get_edited_scene_root()
	root.get_node("Player").position = Vector2(80, 32)
	root.get_node("Player/Shape").shape.size = Vector2(20, 24)
	var timer := root.get_node("Timer")
	for c in timer.timeout.get_connections():
		timer.timeout.disconnect(c.callable)
	timer.timeout.connect(Callable(root, "_on_timer_timeout").bind(2), CONNECT_PERSIST | CONNECT_ONE_SHOT)
	root.get_node("Enemy").position = Vector2(220, 40)
	root.get_node("Player").remove_from_group("savable")
	await _save_open("06-props-signal", "res://main.tscn")
	# A new external resource: shows how existing ext ids are numbered.
	root = EditorInterface.get_edited_scene_root()
	var boss: Node = load("res://enemy.tscn").instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
	boss.name = "Boss"; root.add_child(boss); boss.owner = root
	root.move_child(boss, 0)
	var hud := CanvasLayer.new(); hud.name = "Hud"; root.add_child(hud); hud.owner = root
	hud.set_script(load("res://hud.gd"))
	await _save_open("07-add-ext", "res://main.tscn")
	# .tres history
	var s: Resource = load("res://stats.tres")
	ResourceSaver.save(s, "res://stats.tres")
	_snap("01-resave", "res://stats.tres")
	s.health = 120
	s.curve.set_point_value(1, 0.5)
	s.tags = PackedStringArray(["fast", "small", "elite"])
	ResourceSaver.save(s, "res://stats.tres")
	_snap("02-edit", "res://stats.tres")
	# Binary scene for the unsupported case.
	ResourceSaver.save(load("res://enemy.tscn"), "res://enemy_binary.scn")
	_snap("00-created", "res://enemy_binary.scn")

func _resave() -> void:
	EditorInterface.open_scene_from_path("res://main.tscn")
	await _wait()
	await _save_open("10-first-resave", "res://main.tscn")
	await _save_open("11-second-resave", "res://main.tscn")
	var root := EditorInterface.get_edited_scene_root()
	root.get_node("Score").name = "ScoreLabel"
	await _save_open("12-rename", "res://main.tscn")
	root = EditorInterface.get_edited_scene_root()
	var sprite := root.get_node("Player/Sprite")
	sprite.reparent(root)
	sprite.owner = root
	await _save_open("13-reparent", "res://main.tscn")

func _reload_save(step: String, path: String) -> void:
	EditorInterface.reload_scene_from_path(path)
	await _wait()
	await _save_open(step, path)

func _instances() -> void:
	EditorInterface.open_scene_from_path("res://main.tscn")
	await _wait()
	await _save_open("20-reopen", "res://main.tscn")
	var root := EditorInterface.get_edited_scene_root()
	root.get_node("Boss/Body").modulate = Color(1, 0.2, 0.2, 1)
	root.set_editable_instance(root.get_node("Boss"), true)
	await _save_open("21-boss-override", "res://main.tscn")
	await _reload_save("22-reload-save", "res://main.tscn")
	await _reload_save("23-reload-save", "res://main.tscn")

# ---- Tile map layers (G1.5) ----------------------------------------------------

# The cells the engine reads back from a saved file: the file is loaded again,
# bypassing the cache, and each used cell of every TileMapLayer is listed as
# [x, y, source, atlas x, atlas y, alternative], sorted by y then x. Written to
# $LOREHUB_OUT/<step>-<file>.cells.json; independent of LoreHub's decoder.
func _record_cells(step: String, path: String) -> void:
	var ps: PackedScene = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
	var root := ps.instantiate()
	var layers := {}
	for node in root.find_children("*", "TileMapLayer", true, false):
		var layer := node as TileMapLayer
		var cells := []
		for c in layer.get_used_cells():
			var atlas := layer.get_cell_atlas_coords(c)
			cells.append([c.x, c.y, layer.get_cell_source_id(c), atlas.x, atlas.y, layer.get_cell_alternative_tile(c)])
		cells.sort_custom(func(a, b): return a[1] < b[1] or (a[1] == b[1] and a[0] < b[0]))
		layers[str(root.get_path_to(layer))] = cells
	root.free()
	var f := FileAccess.open(out.path_join(step + "-" + path.get_file() + ".cells.json"), FileAccess.WRITE)
	f.store_string(JSON.stringify({"engine": Engine.get_version_info().string, "layers": layers}, "", true))
	f.close()

func _save_tiles(step: String, path: String) -> void:
	await _save_open(step, path)
	_record_cells(step, path)

func _tiles() -> void:
	var root := Node2D.new()
	root.name = "Level"
	var ground := TileMapLayer.new(); ground.name = "Ground"; root.add_child(ground); ground.owner = root
	var deco := TileMapLayer.new(); deco.name = "Deco"; root.add_child(deco); deco.owner = root
	# Coordinates at both int16 extremes, negative ones, and a source id above 32767
	# (the engine holds it as int16: 40000 reads back as -25536).
	ground.set_cell(Vector2i(0, 0), 0, Vector2i(1, 1), 0)
	ground.set_cell(Vector2i(1, 0), 0, Vector2i(2, 1), 0)
	ground.set_cell(Vector2i(-1, 2), 1, Vector2i(0, 0), 2)
	ground.set_cell(Vector2i(-32768, 32767), 0, Vector2i(3, 4), 0)
	ground.set_cell(Vector2i(32767, -32768), 2, Vector2i(0, 5), 1)
	ground.set_cell(Vector2i(4, -3), 40000, Vector2i(7, 0), 0)
	deco.set_cell(Vector2i(2, 2), 0, Vector2i(0, 0), 0)
	var ps := PackedScene.new(); ps.pack(root)
	ResourceSaver.save(ps, "res://level.tscn")
	root.free()
	EditorInterface.get_resource_filesystem().scan()
	await _wait()
	EditorInterface.open_scene_from_path("res://level.tscn")
	await _wait()
	await _save_tiles("30-editor-save", "res://level.tscn")
	await _save_tiles("31-resave", "res://level.tscn")
	# Paint: two added, one removed, two changed (atlas; source and alternative).
	var scene := EditorInterface.get_edited_scene_root()
	var g: TileMapLayer = scene.get_node("Ground")
	g.set_cell(Vector2i(2, 0), 0, Vector2i(3, 1), 0)
	g.set_cell(Vector2i(-5, -5), 3, Vector2i(1, 0), 0)
	g.erase_cell(Vector2i(1, 0))
	g.set_cell(Vector2i(0, 0), 0, Vector2i(2, 2), 0)
	g.set_cell(Vector2i(-1, 2), 2, Vector2i(0, 0), 1)
	await _save_tiles("32-paint", "res://level.tscn")
	# Clear one layer: Godot then does not store its tile_map_data at all.
	scene = EditorInterface.get_edited_scene_root()
	(scene.get_node("Deco") as TileMapLayer).clear()
	await _save_tiles("33-clear-deco", "res://level.tscn")
	# Fill a block: more cell changes than the decoder lists (50).
	scene = EditorInterface.get_edited_scene_root()
	g = scene.get_node("Ground")
	for y in range(10, 16):
		for x in range(-4, 6):
			g.set_cell(Vector2i(x, y), 0, Vector2i(x & 3, y & 3), 0)
	await _save_tiles("34-fill", "res://level.tscn")

# ---- project.godot (G1.5 PR 4a) ------------------------------------------------
# Each step changes ProjectSettings and saves through ProjectSettings.save(), the
# path the editor's Project Settings dialog uses, then copies project.godot.

func _save_project(step: String) -> void:
	var err := ProjectSettings.save()
	if err != OK:
		push_error("ProjectSettings.save failed: %d" % err)
	await _wait()
	_snap(step, "res://project.godot")

func _key(physical: Key, ctrl := false) -> InputEventKey:
	var e := InputEventKey.new()
	e.physical_keycode = physical
	e.ctrl_pressed = ctrl
	return e

func _mouse(button: MouseButton) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.button_index = button
	return e

func _joy(button: JoyButton) -> InputEventJoypadButton:
	var e := InputEventJoypadButton.new()
	e.button_index = button
	return e

func _project() -> void:
	await _save_project("40-editor-save")
	await _save_project("41-resave")
	# Main scene and a plain string setting.
	ProjectSettings.set_setting("application/run/main_scene", "res://level.tscn")
	ProjectSettings.set_setting("application/config/description", "Fixture project")
	await _save_project("42-main-scene")
	# Two input actions.
	var key_a := _key(KEY_A)
	var mouse_left := _mouse(MOUSE_BUTTON_LEFT)
	ProjectSettings.set_setting("input/move_left", {"deadzone": 0.5, "events": [key_a, _key(KEY_LEFT)]})
	ProjectSettings.set_setting("input/jump", {"deadzone": 0.5, "events": [_key(KEY_SPACE), _joy(JOY_BUTTON_A)]})
	await _save_project("43-input")
	# Edit: deadzone, one event removed and one added, an action removed, an action added.
	ProjectSettings.set_setting("input/move_left", {"deadzone": 0.2, "events": [key_a, mouse_left]})
	ProjectSettings.set_setting("input/jump", null)
	ProjectSettings.set_setting("input/save", {"deadzone": 0.5, "events": [_key(KEY_S, true)]})
	await _save_project("44-input-edit")
	# The same events in another order.
	ProjectSettings.set_setting("input/move_left", {"deadzone": 0.2, "events": [mouse_left, key_a]})
	await _save_project("45-input-reorder")
	# Autoloads ("*" marks a global variable).
	ProjectSettings.set_setting("autoload/Game", "*res://main.gd")
	ProjectSettings.set_setting("autoload/Hud", "res://hud.gd")
	await _save_project("46-autoload")
	# Hud becomes a global variable, Game's script changes, and the two swap order.
	ProjectSettings.set_setting("autoload/Hud", "*res://hud.gd")
	ProjectSettings.set_setting("autoload/Game", "*res://stats.gd")
	var game := ProjectSettings.get_order("autoload/Game")
	var hud := ProjectSettings.get_order("autoload/Hud")
	ProjectSettings.set_order("autoload/Game", hud)
	ProjectSettings.set_order("autoload/Hud", game)
	await _save_project("47-autoload-edit")
	# Other settings: a new section, a feature override, a colour.
	ProjectSettings.set_setting("display/window/size/viewport_width", 1920)
	ProjectSettings.set_setting("display/window/size/viewport_width.mobile", 1280)
	ProjectSettings.set_setting("layer_names/2d_physics/layer_1", "player")
	ProjectSettings.set_setting("rendering/environment/defaults/default_clear_color", Color(0.1, 0.2, 0.3, 1))
	await _save_project("48-settings")
	# Back to the default (no longer saved), the only layer name cleared (its section
	# goes), the override changed.
	ProjectSettings.set_setting("display/window/size/viewport_width", 1152)
	ProjectSettings.set_setting("layer_names/2d_physics/layer_1", "")
	ProjectSettings.set_setting("display/window/size/viewport_width.mobile", 720)
	await _save_project("49-settings-reset")
