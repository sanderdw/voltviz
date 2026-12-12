[VoltViz documentation](../README.md) / [Explanation](../README.md#explanation)

# How a sound reaches a visualizer

One song can drive a spectrum, a moving camera and a beat flash. They share a clock, but each needs a different description of the sound.

## The source splits in two

The engine owns the audio context for the session. One branch feeds the analyzer with the source signal. A second branch supplies waveform and spectrum data for drawing. Auto Gain smooths the level of this display branch and freezes during silence. A quiet microphone can produce a readable picture without moving the thresholds that decide the beat.

## From samples to rhythm

Every 5.8 ms or so the analyzer advances by one hop. A 1,024-point transform groups the sound into frequency bands. Comparing each band with its recent neighbors reduces apparent attacks from vibrato. A separate set of filters follows the bass waveform directly because the lowest frequencies occupy very few transform bins.

The tempo estimator periodically compares recent onset patterns with delayed copies. Strong alignment at several multiples of a delay supports a candidate beat period. Music style helps choose among related tempos. The phase tracker then asks where that pulse sits relative to the attacks. This distinction explains how a display can read the right BPM and still move on the offbeat.

## From rhythm to a picture

A grid keeps time through gaps. A visible hit needs evidence near a pulse. A break can therefore leave the grid running while the large flashes stop. A weaker accent can move a scene before the tempo settles. Each renderer sees one frame containing the same decisions, even when two scenes overlap.

The [animated walkthrough](../explainer/how-voltviz-hears-the-beat.html) simulates this sequence with a generated groove. Play the groove, change the music style and toggle Auto Gain. Its diagrams illustrate the decisions. For measurements on a file, use [Tuning Studio](../tutorials/inspect-a-track.md).

[What a frame contains](../reference/audio.md) · [Why bass and beats disagree](detection.md) · [Timing and latency](latency.md)
