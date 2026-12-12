@tool
extends EditorPlugin

# Drives the editor through a fixed sequence of edits. After every save the
# saved file's bytes are copied to $LOREHUB_OUT/<step>-<file>. The plan comes
# from $LOREHUB_PLAN: "base" (build and edit from scratch), "resave" (open
# main.tscn, save, rename, save: for scenes made by an older editor).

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
