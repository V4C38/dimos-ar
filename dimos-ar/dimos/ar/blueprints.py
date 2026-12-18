from __future__ import annotations

from dimos.ar.module import ARModule
from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner
from dimos.ar.robot.capabilities import blueprint_has_object_detection
from dimos.ar.robot.profiles.profile import RobotName
from dimos.core.coordination.blueprints import Blueprint, MetaBlueprint, autoconnect
from dimos.navigation.go2.replanning_a_star.module import ReplanningAStarPlanner
from dimos.protocol.service.system_configurator.clock_sync import ClockSyncConfigurator

try:
    from dimos.robot.unitree.go2.blueprints.smart.unitree_go2 import unitree_go2
except ModuleNotFoundError:
    unitree_go2 = None

try:
    from dimos.robot.unitree.go2.blueprints.agentic.unitree_go2_agentic import (
        unitree_go2_agentic,
    )
except ModuleNotFoundError:
    unitree_go2_agentic = None


def _go2_ar_blueprint(source: MetaBlueprint, *, agent: bool = False) -> Blueprint:
    from dimos.ar.robot.go2_retryable_connection import RetryableGo2Connection
    from dimos.robot.unitree.go2.connection import GO2Connection

    native = source.solidify()
    native_args = {atom.module: atom.kwargs for atom in native.active_blueprints}
    replacements = {ReplanningAStarPlanner: ARReplanningAStarPlanner}
    if agent:
        from dimos.agents.agent import Agent
        from dimos.agents.skills.person_follow import PersonFollowSkillContainer
        from dimos.agents.skills.speak_skill import SpeakSkill
        from dimos.agents.system_prompt import SYSTEM_PROMPT
        from dimos.ar.robot.guarded_agent import ARGuardedAgent, ARPersonFollowSkillContainer

        native = native.disabled_modules(SpeakSkill)
        # Keep the native safety and skill rules, replacing its speaker-only UX.
        before, communication, after = SYSTEM_PROMPT.partition("# COMMUNICATION")
        _, coordination, skills = after.partition("# SKILL COORDINATION")
        if not communication or not coordination:
            raise ValueError("Unexpected dimOS agent prompt sections; review AR instructions")
        prompt = before + """# COMMUNICATION
The AR client displays and reads your reply aloud. Communicate only through plain-text replies.
Every reply must be one or two short sentences, with at most 30 words total.
State the target and confirmed action when relevant. Report motion or arrival only with evidence.

# AR DESTINATION MARKER
For "that door" or a similar request, use robot observations to identify the real door or
object. Use ar_get_client_pose if available to help identify where the wearer is looking.
If you still cannot identify the intended destination safely, ask one short clarifying question
before moving, even when the general behavior rules suggest making an assumption.
Use ar_place_marker with id "destination" and a short title only for the actual destination
of the current navigation task. Its x, y, and z must come from measured or mapped observations
of that destination in native dimOS odometry coordinates, in meters. A viewing ray gives
direction only. Never guess coordinates or use the wearer pose or robot pose as a substitute.
Remove a previously placed destination marker with ar_remove_marker when that destination
changes or navigation ends. Place a new marker only when the new destination is grounded.
If you lack a verified position or marker placement fails, proceed with safe native navigation
to a resolved destination. AR markers and wearer localization are never navigation prerequisites.

# SKILL COORDINATION""" + skills.replace(" with `speak`", "")
        native_args[Agent] = {**native_args[Agent], "system_prompt": prompt}
        replacements.update({
            Agent: ARGuardedAgent,
            PersonFollowSkillContainer: ARPersonFollowSkillContainer,
        })
    composed = autoconnect(
        native.disabled_modules(GO2Connection, *replacements),
        RetryableGo2Connection.blueprint(
            instance_name=GO2Connection.name, **native_args[GO2Connection]
        ),
        *(adapter.blueprint(**native_args[original]) for original, adapter in replacements.items()),
        ARModule.blueprint(
            robot=RobotName.UNITREE_GO2,
            navigation_map=True,
            agent=agent,
            object_detection=blueprint_has_object_detection(native),
        ),
    ).solidify()
    # One worker per active module keeps sensor processing from starving the AR worker.
    return composed.global_config(n_workers=len(composed.active_blueprints)).configurators(
        ClockSyncConfigurator()
    )


unitree_go2_ar = _go2_ar_blueprint(unitree_go2) if unitree_go2 is not None else None
unitree_go2_ar_agentic = (
    _go2_ar_blueprint(unitree_go2_agentic, agent=True) if unitree_go2_agentic is not None else None
)
