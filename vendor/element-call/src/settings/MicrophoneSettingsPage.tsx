/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { type FC, useEffect } from "react";
import { Root as Form } from "@vector-im/compound-web";

import { useMediaDevices } from "../MediaDevicesContext";
import { useUrlParams } from "../UrlParams";
import { MicrophoneSettings } from "./MicrophoneSettings";
import styles from "./MicrophoneSettingsPage.module.css";

export const MicrophoneSettingsPage: FC = () => {
  const devices = useMediaDevices();
  const { audioInput, audioOutput } = useUrlParams();

  useEffect(() => {
    if (audioInput) devices.audioInput.select(audioInput);
    if (audioOutput) devices.audioOutput.select(audioOutput);
  }, [audioInput, audioOutput, devices]);

  return (
    <Form className={styles.page}>
      <MicrophoneSettings />
    </Form>
  );
};
