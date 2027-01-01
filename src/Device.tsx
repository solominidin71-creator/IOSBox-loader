import { useCallback, useEffect, useRef, useState } from "react";
import "./Device.css";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { Modal } from "./components/Modal";
import { useError } from "./ErrorContext";
import { AppError } from "./errors";
import { FiSmartphone, FiTablet } from "react-icons/fi";
import { deviceModelName } from "./deviceModels";

export type DeviceInfo = {
  name: string;
  id: number;
  udid: string;
  productType?: string | null;
  connectionType: "USB" | "Network" | "Unknown";
  version: string;
};

export const Device = ({
  selectedDevice,
  setSelectedDevice,
  registerRefresh,
  onPairingRequest,
  onDeviceLost,
}: {
  selectedDevice: DeviceInfo | null;
  setSelectedDevice: (device: DeviceInfo | null) => void;
  registerRefresh?: (fn?: () => void) => void;
  onPairingRequest?: () => void;
  onDeviceLost?: (device:DeviceInfo) => void;
}) => {
  const { t } = useTranslation();
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [showUdid, setShowUdid] = useState<string | null>(null);
  const [waitingToPair, setWaitingToPair] = useState<DeviceInfo | null>(null);
  const [showPairingModal, setShowPairingModal] = useState(false);

  const selectedDeviceRef=useRef(selectedDevice);
  selectedDeviceRef.current=selectedDevice;
  const listingDevices = useRef<boolean>(false);
  const pairingRequestId = useRef<number>(0);
  const pairingModalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { err } = useError();

  const clearPairingModalTimer = useCallback(() => {
    if (pairingModalTimer.current) {
      clearTimeout(pairingModalTimer.current);
      pairingModalTimer.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPairingModalTimer();
    };
  }, [clearPairingModalTimer]);

  const selectDevice = useCallback(
    (device: DeviceInfo | null) => {
      const requestId = ++pairingRequestId.current;
      clearPairingModalTimer();
      setShowPairingModal(false);
      setWaitingToPair(device);

      if (device) {
        pairingModalTimer.current = setTimeout(() => {
          if (pairingRequestId.current === requestId) {
            setShowPairingModal(true);
            onPairingRequest?.();
          }
        }, 100);
      }

      invoke("set_selected_device", { device })
        .then(() => {
          if (pairingRequestId.current !== requestId) {
            return;
          }
          clearPairingModalTimer();
          setShowPairingModal(false);
          setWaitingToPair(null);
          setSelectedDevice(device);
        })
        .catch((e) => {
          if (pairingRequestId.current !== requestId) {
            return;
          }

          const message = String((e.message ?? e) ?? "Unknown error");
          if (message !== "Pairing cancelled") {
            toast.error(err(t("device.failed_select"), e));
          }
          clearPairingModalTimer();
          setShowPairingModal(false);
          setWaitingToPair(null);
        });
    },
    [clearPairingModalTimer, setSelectedDevice, t, onPairingRequest],
  );

  const loadDevices = useCallback(async () => {
    if (listingDevices.current) return;
    const promise = new Promise<number>(async (resolve, reject) => {
      listingDevices.current = true;
      try {
        const results = await invoke<
          Array<{ Ok: DeviceInfo } | { Err: AppError }>
        >("list_devices");

        const devices: DeviceInfo[] = [];
        for (const result of results) {
          if ("Ok" in result) {
            devices.push(result.Ok);
          } else if ("Err" in result) {
            toast.error(err(t("device.unable_load_devices_prefix"), result.Err));
          }
        }

        setDevices(devices);
        const selectedDevice=selectedDeviceRef.current;
        if (selectedDevice) {
          const stillAvailable = devices.find(
            (d) => d.id === selectedDevice.id,
          );
          if (!stillAvailable) {
            if(results.every(result=>"Ok" in result))onDeviceLost?.(selectedDevice);
            selectDevice(null);
          }
        }
        if (devices.length > 0) {
          const devicesWithPairing = await Promise.all(
            devices.map(async (device) => {
              const hasPairing = await invoke<boolean>("has_stored_rppairing", {
                device,
              });
              return hasPairing ? device : null;
            }),
          )
            .catch(() => [])
            .then((results) =>
              results.filter((d): d is DeviceInfo => d !== null),
            );
          if (devicesWithPairing.length > 0) {
            selectDevice(devicesWithPairing[0]);
          }
        }
        listingDevices.current = false;
        resolve(devices.length);
      } catch (e) {
        setDevices([]);
        selectDevice(null);
        listingDevices.current = false;
        reject(e);
      }
    });

    toast.promise(promise, {
      loading: t("device.loading_devices"),
      success: (count) => {
        if (count === 0) {
          return t("device.no_devices_found");
        }
        return count > 1 ? t("device.found_devices") : t("device.found_device");
      },
      error: (e) => err(t("device.unable_load_devices_prefix"), e),
    });
  }, [setDevices, selectDevice, t, onDeviceLost]);
  useEffect(() => {
    loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    registerRefresh?.(loadDevices);
    return () => registerRefresh?.(undefined);
  }, [registerRefresh, loadDevices]);

  return (
    <>
      <Modal
        isOpen={showPairingModal && waitingToPair !== null}
        close={() => {
          pairingRequestId.current += 1;
          clearPairingModalTimer();
          setShowPairingModal(false);
          invoke("cancel_pairing").catch(() => { });
          setWaitingToPair(null);
        }}
      >
        <div className="pairing-modal-content">
          <div className="spinner" />
          <h2>
            {t("device.pairing_in_progress_header", {
              device: waitingToPair?.name ?? "Unknown Device",
            })}
          </h2>
          <p>{t("device.pairing_in_progress_hint")}</p>
          <button
            onClick={async () => {
              pairingRequestId.current += 1;
              clearPairingModalTimer();
              setShowPairingModal(false);
              await invoke("cancel_pairing");
              setWaitingToPair(null);
            }}
          >
            {t("device.pairing_cancel")}
          </button>
        </div>
      </Modal>
      <h2 style={{ marginTop: 0 }}>{t("device.title")}</h2>
      <div className="credentials-container">
        {devices.length === 0 && (
          <div>{t("device.no_devices_found_period")}</div>
        )}
        {devices.map((device) => {
          const isActive = selectedDevice?.id === device.id;
          return (
            <div className="device-row" key={device.id}>
            <button
              className={"device-card card" + (isActive ? " active" : "")}
              onClick={() => selectDevice(device)}
              disabled={waitingToPair !== null}
            >
              <div className="device-identification">
                <span className="device-symbol">{device.productType?.startsWith("iPad") ? <FiTablet aria-hidden="true" /> : <FiSmartphone aria-hidden="true" />}</span>
                <div className="device-meta">
                  <span className="device-name">{deviceModelName(device.productType) ?? t("device.model_unknown")}</span>
                  <span>{device.name}</span>
                  <span className="device-connection">
                    {device.productType?.startsWith("iPad") ? "iPadOS" : "iOS"} {device.version} · {device.connectionType === "Network" ? "Wi-Fi" : device.connectionType === "USB" ? "USB" : t("device.connection_unknown")}
                  </span>
                </div>
              </div>
              {isActive && (
                <span className="device-selected-pill">
                  {t("device.selected")}
                </span>
              )}
            </button>
            {isActive && device.udid && (
              <div className="device-udid-row">
                <span>UDID: {showUdid === device.udid ? device.udid : "••••" + device.udid.slice(-4)}</span>
                <button type="button" onClick={() => setShowUdid(showUdid === device.udid ? null : device.udid)}>{t(showUdid === device.udid ? "device.hide_udid" : "device.show_udid")}</button>
                <button type="button" onClick={async () => {
                  try { await navigator.clipboard.writeText(device.udid); toast.success(t("common.copied_success")); }
                  catch { toast.error(t("device.copy_failed")); }
                }}>{t("device.copy_udid")}</button>
              </div>
            )}
            </div>
          );
        })}
        <button disabled={waitingToPair !== null} onClick={loadDevices}>
          {t("common.refresh")}
        </button>
        <details className="device-wifi-help"><summary>{t("device.wifi_help_title")}</summary><p>{t("device.wifi_help_text")}</p></details>
      </div>
    </>
  );
};
