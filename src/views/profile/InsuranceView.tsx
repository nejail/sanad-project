import React, { useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { Badge, Banner, Card, Field, IconName, IconTile, PrimaryButton, Row, Screen, SectionLabel } from '../../components/ui';
import { INSURANCE_PLAN, InsuranceInput, insuranceActive, insuranceStatusText, validateInsurance } from '../../models/insurance';
import { ScreenProps } from '../../navigation/types';
import { useAccount, useApp } from '../../viewModels/AppContext';
import { colors, font } from '../../theme';

/**
 * Profile > Car Insurance (added after the 2 December 2026 user testing).
 * The driver sends their policy for verification. Benefits only apply once SANAD has verified it:
 * covered roadside help, and a discount on everything else (demo plan, see models/insurance.ts).
 */
export default function InsuranceView({ navigation }: ScreenProps<'Insurance'>) {
  const { user } = useAccount();
  const { saveInsurance, removeInsurance, reviewInsuranceOnDevice, dataSource } = useApp();
  const current = user.insurance;
  const [editing, setEditing] = useState(!current || current.status === 'rejected');
  const [form, setForm] = useState<InsuranceInput>({
    company: current?.company ?? '',
    policyNumber: current?.policyNumber ?? '',
    expiry: current?.expiry ?? '',
  });
  const [errors, setErrors] = useState<Partial<Record<keyof InsuranceInput, string>>>({});

  const submit = () => {
    const found = validateInsurance(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    const saved = saveInsurance(form);
    setEditing(false);
    Alert.alert('Sent for verification', `We will check your ${saved.company} policy. Your benefits start once it is verified, and we will let you know.`);
  };

  const remove = () =>
    Alert.alert('Remove insurance', 'Your bookings will be priced without insurance.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => { removeInsurance(); setForm({ company: '', policyNumber: '', expiry: '' }); setEditing(true); } },
    ]);

  const active = insuranceActive(current);
  const tone = !current ? 'info' : active ? 'success' : current.status === 'rejected' ? 'danger' : 'warn';
  const badge = !current ? 'Not added' : active ? 'Verified' : current.status === 'pending' ? 'Pending' : current.status === 'rejected' ? 'Not verified' : 'Expired';

  return (
    <Screen
      title="Car Insurance"
      footer={editing ? <PrimaryButton label="Send for Verification" icon="shield-checkmark-outline" onPress={submit} testID="insurance-submit" /> : undefined}
    >
      <Text style={font.body}>Have car insurance? Add your policy and, once it is verified, SANAD applies your benefits to every booking automatically.</Text>

      {current && !editing ? (
        <Card style={{ gap: 8 }} testID="insurance-card">
          <View style={styles.row}>
            <Text style={[font.h3, { flex: 1 }]}>{current.company}</Text>
            <Badge label={badge} tone={tone} />
          </View>
          <Row label="Policy number" value={current.policyNumber} />
          <Row label="Valid until" value={current.expiry} />
          <Text style={font.small} testID="insurance-status">{insuranceStatusText(current)}</Text>
        </Card>
      ) : null}

      {current?.status === 'pending' && !editing ? (
        <Banner icon="time-outline" text="Waiting for verification. Until your policy is verified, bookings are priced as usual." />
      ) : null}
      {current?.status === 'rejected' ? <Banner tone="danger" text={current.reviewNote ?? 'We could not verify this policy. Check the details and send them again.'} /> : null}
      {active ? <Banner tone="success" icon="shield-checkmark-outline" text="Verified: your benefits apply on Review Order when you book." /> : null}

      {editing ? (
        <View style={{ gap: 14 }}>
          <Field label="Insurance company" value={form.company} onChangeText={(company) => setForm({ ...form, company })} placeholder="e.g. your insurer's name" error={errors.company} testID="insurance-company" />
          <Field label="Policy number" value={form.policyNumber} onChangeText={(policyNumber) => setForm({ ...form, policyNumber })} placeholder="As shown on your insurance card" autoCapitalize="characters" error={errors.policyNumber} testID="insurance-policy" />
          <Field label="Valid until" value={form.expiry} onChangeText={(expiry) => setForm({ ...form, expiry })} placeholder="YYYY-MM-DD" keyboardType="numbers-and-punctuation" error={errors.expiry} testID="insurance-expiry" />
          <Text style={font.small}>Benefits do not apply straight away: SANAD verifies the policy first.</Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <PrimaryButton label="Change Details" variant="secondary" icon="create-outline" onPress={() => setEditing(true)} testID="insurance-edit" />
          <PrimaryButton label="Remove Insurance" variant="secondary" icon="trash-outline" onPress={remove} testID="insurance-remove" />
        </View>
      )}

      <SectionLabel>What you get once verified</SectionLabel>
      {INSURANCE_PLAN.map((b) => (
        <Card key={b.title} style={styles.row}>
          <IconTile name={b.icon as IconName} />
          <View style={{ flex: 1 }}>
            <Text style={[font.h3, { fontSize: 15 }]}>{b.title}</Text>
            <Text style={font.small}>{b.text}</Text>
          </View>
        </Card>
      ))}
      <Text style={font.small}>Demo plan: SANAD is not connected to insurers yet, so the benefits above are an example.</Text>

      {current?.status === 'pending' && dataSource === 'device' ? (
        <Card style={{ gap: 10, borderStyle: 'dashed' }} testID="insurance-demo">
          <Text style={{ color: colors.text, fontWeight: '700' }}>Demo only: SANAD's check</Text>
          <Text style={font.small}>On a phone without Firebase there is no admin, so play SANAD's answer here.</Text>
          <PrimaryButton label="Mark as Verified" icon="checkmark-circle-outline" onPress={() => reviewInsuranceOnDevice(true)} testID="insurance-demo-verify" />
          <PrimaryButton label="Mark as Not Verified" variant="secondary" onPress={() => reviewInsuranceOnDevice(false)} testID="insurance-demo-reject" />
        </Card>
      ) : null}
      {!editing ? <PrimaryButton label="Done" variant="secondary" onPress={() => navigation.goBack()} /> : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
});
