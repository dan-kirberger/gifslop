from gifslop import render
from gifslop.render import Keyframe, Layer, flip_at, transform_at


def layer(**kw):
    return Layer(asset="abc", keyframes=[Keyframe(t=0, x=0.5, y=0.5, scale=0.3, rotation=0)], **kw)


def test_flip_toggles_at_each_turn():
    lay = layer(flips=[1.0, 2.0])
    assert [flip_at(lay, t) for t in (0.5, 1.0, 1.5, 2.5)] == [False, True, True, False]
    assert flip_at(layer(flip=True), 0) is True


def test_keyframes_interpolate_linearly():
    lay = Layer(
        asset="abc",
        animate=True,
        keyframes=[Keyframe(t=0, x=0, y=0, scale=0.2, rotation=0), Keyframe(t=2, x=1, y=0.5, scale=0.4, rotation=90)],
    )
    k = transform_at(lay, 1.0)
    assert (k.x, k.y, round(k.scale, 6), k.rotation) == (0.5, 0.25, 0.3, 45)
    assert transform_at(lay, -1).x == 0 and transform_at(lay, 5).x == 1


def test_private_exports_only_for_their_owner():
    mine = {"private": True, "owner": {"id": "ts:a@example.com", "name": "A"}}
    assert render.can_see(mine, "ts:a@example.com")
    assert not render.can_see(mine, "ts:b@example.com")
    assert render.can_see({"private": False, "owner": {"id": "x"}}, "anyone")
    assert render.can_see({"private": True, "owner": None}, "anyone")  # old, unowned


def test_old_exports_reopen_from_their_request():
    meta = {
        "id": "20260101-000000-abcdef",
        "start": 10.0,
        "end": 12.5,
        "request": {"captions": [{"text": "hi", "start": 10, "end": 11}], "layers": [{"asset": "zzz", "keyframes": []}]},
    }
    clip = render.clip_of(meta)
    assert (clip["inT"], clip["outT"]) == (10.0, 12.5)
    assert clip["captions"][0]["text"] == "hi" and clip["captions"][0]["id"]
    assert clip["layers"][0]["name"] == "sticker" and clip["layers"][0]["id"]
    assert render.clip_of({**meta, "clip": {"inT": 1}}) == {"inT": 1}
