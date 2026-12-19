# LoreHub fixture check (unreal-config-diff): what the engine loaded from a hand-written config.
# Copy ue-5.8/comment-continuation.ini to <project>/Config/DefaultGame.ini, then run headless:
#   UnrealEditor-Cmd.exe <project>.uproject -run=pythonscript -script=<this file> -unattended -NullRHI
# with LOREHUB_FIXTURE_OUT set to an empty folder. It writes the General Project Settings string
# properties as the engine loaded them (comment-continuation.engine.json). Synthetic content only.
import json, os, unreal

out = os.environ["LOREHUB_FIXTURE_OUT"]
settings = unreal.get_default_object(unreal.load_class(None, "/Script/EngineSettings.GeneralProjectSettings"))
names = ["CompanyDistinguishedName", "CompanyName", "CopyrightNotice", "Description", "Homepage",
         "LicensingTerms", "PrivacyPolicy", "ProjectVersion", "SupportContact"]
loaded = {name: str(settings.get_editor_property(name)) for name in names}
with open(os.path.join(out, "comment-continuation.engine.json"), "w", newline="\n") as f:
    json.dump(loaded, f, indent=2, sort_keys=True)
    f.write("\n")
unreal.log("lorehub fixture: wrote %d settings" % len(loaded))
